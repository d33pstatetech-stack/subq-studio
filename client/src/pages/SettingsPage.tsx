import { useCallback, useEffect, useMemo, useState } from 'react'
import { fetchHealth, fetchLlmConfig, saveLlmConfig, testLlmProvider, type LlmTestResult } from '../lib/api'
import type { LlmConfig, LlmProvider } from '../lib/types'
import {
  Badge, Banner, Button, Field, IconButton, Input, PageHeader, Select, Spinner, useConfirm, useToast,
} from '../ui/primitives'
import Icon from '../ui/Icon'

const KNOWN = [
  { provider: 'explabs', apiKeyEnv: 'EXPLABS_API_KEY', baseUrl: 'https://api.experientiallabs.ai/v1' },
  { provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1' },
  { provider: 'venice', apiKeyEnv: 'VENICE_API_KEY', baseUrl: 'https://api.venice.ai/api/v1' },
]

function baseUrlError(v: string): string | null {
  const value = v.trim()
  if (!value) return 'Base URL is required'
  let u: URL
  try { u = new URL(value) } catch { return 'Must be a valid absolute URL' }
  if (u.protocol !== 'https:') return 'Must use https://'
  if (u.username || u.password) return 'Must not embed credentials'
  if (u.search || u.hash) return 'Must not carry a query string or fragment'
  return null
}

export default function SettingsPage() {
  const { toast } = useToast()
  const confirm = useConfirm()
  const [config, setConfig] = useState<LlmConfig | null>(null)
  /** Per row: its position in the stored chain (-1 for a row added here). */
  const [origin, setOrigin] = useState<number[]>([])
  const [savedJson, setSavedJson] = useState('')
  const [health, setHealth] = useState<any>(null)
  const [saving, setSaving] = useState(false)
  const [addPreset, setAddPreset] = useState('openrouter')
  const [testing, setTesting] = useState<number | null>(null)
  const [testResults, setTestResults] = useState<Record<number, LlmTestResult>>({})

  const load = useCallback(() => {
    fetchLlmConfig()
      .then((r) => {
        setConfig(r.config)
        setOrigin(r.config.providers.map((_, i) => i))
        setSavedJson(JSON.stringify(r.config))
        setTestResults({})
      })
      .catch((e) => toast('Could not load LLM config', 'error', e.message))
    fetchHealth().then(setHealth).catch(() => {})
  }, [toast])
  useEffect(load, [load])

  const dirty = !!config && JSON.stringify(config) !== savedJson
  const issues = useMemo(() => {
    const out: Record<number, { baseUrl?: string; model?: string }> = {}
    ;(config?.providers || []).forEach((p, i) => {
      const row: { baseUrl?: string; model?: string } = {}
      const base = baseUrlError(p.baseUrl || '')
      if (base) row.baseUrl = base
      if (!String(p.model || '').trim()) row.model = 'Model is required (e.g. vendor/model)'
      if (Object.keys(row).length) out[i] = row
    })
    return out
  }, [config])
  const hasIssues = Object.keys(issues).length > 0

  function update(i: number, patch: Partial<LlmProvider>) {
    setConfig((c) => c && { ...c, providers: c.providers.map((p, j) => (j === i ? { ...p, ...patch } : p)) })
  }
  function move(i: number, dir: -1 | 1) {
    const j = i + dir
    setConfig((c) => {
      if (!c || j < 0 || j >= c.providers.length) return c
      const providers = [...c.providers]
      ;[providers[i], providers[j]] = [providers[j], providers[i]]
      return { ...c, providers }
    })
    // The stored keys follow their rows, not their positions.
    setOrigin((o) => {
      if (j < 0 || j >= o.length) return o
      const next = [...o]
      ;[next[i], next[j]] = [next[j], next[i]]
      return next
    })
  }
  function add() {
    const preset = KNOWN.find((k) => k.provider === addPreset) || KNOWN[1]
    setConfig((c) => c && {
      ...c,
      providers: [...c.providers, { provider: preset.provider, apiKeyEnv: preset.apiKeyEnv, baseUrl: preset.baseUrl, model: '', apiKey: '' }],
    })
    setOrigin((o) => [...o, -1])
  }
  async function remove(i: number) {
    if (!config) return
    const p = config.providers[i]
    if (config.providers.length <= 1) return
    const ok = await confirm({
      title: 'Remove this provider from the chain?',
      description: `${p.provider || 'custom'} · ${p.model || 'unnamed model'} will no longer be tried by the enhancer.`,
      confirmLabel: 'Remove',
      destructive: true,
    })
    if (!ok) return
    setConfig((c) => c && c.providers.length > 1 ? { ...c, providers: c.providers.filter((_, j) => j !== i) } : c)
    setOrigin((o) => o.filter((_, j) => j !== i))
  }
  async function save() {
    if (!config || hasIssues) return
    setSaving(true)
    try {
      // An untouched key travels as `***` plus the row it came from.
      const providers = config.providers.map((p, i) => (p.apiKey === '***' && origin[i] >= 0 ? { ...p, apiKeyFrom: origin[i] } : p))
      const r = await saveLlmConfig({ providers })
      setConfig(r.config)
      setOrigin(r.config.providers.map((_, i) => i))
      setSavedJson(JSON.stringify(r.config))
      toast('Enhancer chain saved', 'success', `${r.config.providers.length} provider${r.config.providers.length > 1 ? 's' : ''}`)
    } catch (e) {
      toast('Save failed', 'error', (e as Error).message)
    } finally {
      setSaving(false)
    }
  }
  async function test(i: number) {
    if (!config) return
    setTesting(i)
    try {
      const provider = config.providers[i]
      const r = await testLlmProvider(i, origin[i] >= 0 ? { ...provider, apiKeyFrom: origin[i] } : provider)
      setTestResults((m) => ({ ...m, [i]: r }))
      if (r.ok) toast('Provider answered', 'success', `${r.actualModel || r.model} · ${r.latency_ms ?? '?'} ms`)
      else toast('Provider test failed', 'error', r.error || 'No response')
    } catch (e) {
      const r = { ok: false, error: (e as Error).message }
      setTestResults((m) => ({ ...m, [i]: r }))
      toast('Provider test failed', 'error', r.error)
    } finally {
      setTesting(null)
    }
  }

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-4">
      <PageHeader icon="settings" title="Settings" description="Enhancer chain order, provider configuration and studio info." />

      <section className="panel flex flex-col gap-3 p-4">
        <header className="flex flex-wrap items-center gap-2">
          <span className="grid size-8 place-items-center rounded-lg bg-accent/15 text-accent-soft"><Icon name="sparkles" size={16} /></span>
          <div className="min-w-0">
            <h2 className="text-h3 font-bold text-t1">Prompt enhancer chain</h2>
            <p className="text-micro text-t3">Tried top to bottom; the first provider that answers wins.</p>
          </div>
          <span className="ml-auto flex items-center gap-2">
            {dirty ? <Badge tone="warn">Unsaved changes</Badge> : null}
            <Button size="sm" variant="primary" onClick={save} loading={saving} disabled={!config || !dirty || hasIssues}>Save</Button>
          </span>
        </header>

        {hasIssues ? <Banner tone="warn" title="Fix the highlighted fields before saving." /> : null}

        {!config ? (
          <div className="grid place-items-center py-10" aria-busy="true"><Spinner /><span className="sr-only">Loading enhancer chain…</span></div>
        ) : (
          <div className="flex flex-col gap-2.5">
            {config.providers.map((p, i) => {
              const rowIssues = issues[i] || {}
              const result = testResults[i]
              return (
                <div key={i} className="rounded-xl border border-line bg-s2 p-3">
                  <div className="mb-2 flex flex-wrap items-center gap-1.5">
                    <Badge tone="accent">#{i + 1}</Badge>
                    <Badge tone="neutral">{p.provider || 'custom'}</Badge>
                    {p.apiKeyEnv ? <Badge tone="info" icon="key">{p.apiKeyEnv}</Badge> : null}
                    <span className="ml-auto flex items-center gap-0.5">
                      <Button size="sm" variant="secondary" onClick={() => test(i)} loading={testing === i} disabled={testing !== null}>
                        <Icon name="bolt" size={12} /> Test
                      </Button>
                      <IconButton icon="chevronDown" label="Move up" className="rotate-180" onClick={() => move(i, -1)} disabled={i === 0} />
                      <IconButton icon="chevronDown" label="Move down" onClick={() => move(i, 1)} disabled={i === config.providers.length - 1} />
                      <IconButton icon="trash" label="Remove provider" className="hover:text-crit" onClick={() => remove(i)} disabled={config.providers.length === 1} />
                    </span>
                  </div>
                  {result ? (
                    <p role={result.ok ? 'status' : 'alert'}
                      className={result.ok ? 'mb-2 text-micro text-pass' : 'mb-2 text-micro text-crit'}>
                      {result.ok
                        ? `Answered in ${result.latency_ms ?? '?'} ms as ${result.actualModel || result.model}: “${String(result.content || '').slice(0, 60)}”`
                        : `Test failed: ${result.error || 'no response'}`}
                    </p>
                  ) : null}
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <Field label="Base URL" className="sm:col-span-2" error={rowIssues.baseUrl}>
                      <Input value={p.baseUrl} onChange={(e) => update(i, { baseUrl: e.target.value })} className="font-mono text-micro" placeholder="https://openrouter.ai/api/v1" />
                    </Field>
                    <Field label="Model" error={rowIssues.model}>
                      <Input value={p.model} onChange={(e) => update(i, { model: e.target.value })} className="font-mono text-micro" placeholder="vendor/model" />
                    </Field>
                    <Field label="API key" hint={p.apiKey === '***' ? 'stored' : 'optional override'}
                      description={p.apiKeyEnv ? `Empty uses the ${p.apiKeyEnv} secret.` : 'Stored in the studio database.'}>
                      <Input type="password" value={p.apiKey === '***' ? '' : p.apiKey} onChange={(e) => update(i, { apiKey: e.target.value })}
                        placeholder={p.apiKey === '***' ? '•••••• (unchanged)' : 'paste a key'} className="font-mono text-micro" autoComplete="off" />
                    </Field>
                  </div>
                </div>
              )
            })}
            <div className="flex flex-wrap items-center gap-2">
              <Select value={addPreset} onChange={(e) => setAddPreset(e.target.value)} aria-label="Provider preset to add" className="h-9 w-auto text-micro">
                {KNOWN.map((k) => <option key={k.provider} value={k.provider}>{k.provider}</option>)}
              </Select>
              <Button size="sm" variant="secondary" onClick={add}><Icon name="plus" size={13} /> Add provider</Button>
            </div>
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
        <p className="text-micro text-t3">
          LLM override keys entered above are stored in D1 (plain text) for a single-operator studio behind Cloudflare Access;
          prefer the named Worker secrets.
        </p>
      </section>
    </div>
  )
}
