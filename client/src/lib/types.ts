export type ProviderId = 'muapi' | 'replicate' | 'wavespeed'

export interface ProviderInfo {
  id: ProviderId
  label: string
  secretName: string
  configured: boolean
  balance: boolean
}

export interface Model {
  provider: ProviderId
  id: string
  name: string
  description?: string
  category: string
  family?: string | null
  group_of?: string | null
  cost: number
  cost_currency: string
  dynamic_pricing: number
  endpoint: string
  /** Only present on the detail route; the catalog list omits it. */
  estimate_endpoint?: string | null
  playground_url?: string | null
  run_count: number
  is_official: number
  version_id?: string | null
}

export type ParamOption = string | number | boolean | null

export interface ParamSpec {
  type: string
  options?: ParamOption[]
  required?: boolean
  default?: unknown
  title?: string
  description?: string
  format?: string
  min?: number
  max?: number
  step?: number
  integer?: boolean
  multipleOf?: number
  exclusiveMinimum?: number | boolean
  exclusiveMaximum?: number | boolean
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  uniqueItems?: boolean
  pattern?: string
  nullable?: boolean
  items?: Partial<ParamSpec>
  properties?: Record<string, Partial<ParamSpec>>
  additionalProperties?: boolean | Partial<ParamSpec>
  $ref?: string
  /** Union branches the catalog kept exact (normalized from anyOf / oneOf). */
  anyOf?: Partial<ParamSpec>[]
  oneOf?: Partial<ParamSpec>[]
}

export interface ParamSchema {
  params: Record<string, ParamSpec>
  defaults: Record<string, unknown>
}

export interface ModelDetail {
  model: Model
  paramSchema: ParamSchema
}

export interface Prediction {
  /** The Worker normalises provider vocabulary to this set. */
  status: 'queued' | 'processing' | 'submitted' | 'completed' | 'failed' | 'canceled'
  outputs: string[]
  error: string
  provider: ProviderId
  requestId: string
}

export interface SubmitResult {
  requestId: string
  provider: ProviderId
  status: string
  cost: number | null
  base_price: number | null
  model: string
  endpoint: string
  raw?: unknown
  error?: string
  message?: string
}

export interface Run {
  id: number
  source_app: string
  provider: ProviderId
  model: string
  enhancement_id: number | null
  external_job_id: string
  status: string
  input_preview: string
  /** Extracted server-side when the Worker has been updated; may be absent. */
  prompt?: string | null
  loras_json: string
  output_urls_json: string
  r2_keys_json: string
  rating: number | null
  notes: string
  cost_hint: string
  created_at: string
  updated_at: string
}

export interface Enhancement {
  id: number
  source_app: string
  kind: string
  raw_prompt: string
  enhanced_prompt: string
  target_provider: string
  target_model: string
  llm_provider: string
  llm_model: string
  template_version: string
  created_at: string
}

export interface Lora {
  id: string
  name: string
  source?: string
  repo?: string
  repo_url?: string
  file?: string
  file_url?: string
  base_model?: string
  base_family?: string
  pipeline?: string
  triggers?: string[]
  instance_prompt?: string
  nsfw?: boolean
  custom?: boolean
  customId?: number
  formats?: Record<string, string>
  note?: string
  group_name?: string
  suggested_target?: string
  /** The catalog model this adapter is meant for, per provider (library rows). */
  muapi_model?: string
  replicate_model?: string
  wavespeed_model?: string
}

export interface ResolveResult {
  source: 'hf' | 'civitai'
  repo: string
  name: string
  base_model: string
  pipeline: string
  triggers: string[]
  nsfw: boolean
  private?: boolean
  candidates: { file: string; file_url: string; recommended: boolean }[]
  file: string | null
  file_url: string | null
  repo_url: string
  formats: Record<string, string>
  version_note?: string
  warnings?: string[]
}

export interface LlmProvider {
  provider?: string
  apiKeyEnv?: string
  baseUrl: string
  model: string
  apiKey: string
  /**
   * Client-only: the row's position in the stored chain, sent with an
   * unchanged (`***`) key so a reorder or a delete can never move a key to
   * another provider.
   */
  apiKeyFrom?: number
}

export interface LlmConfig {
  providers: LlmProvider[]
}

export interface StorageListing {
  configured: boolean
  prefix: string
  recursive: boolean
  folders: string[]
  objects: { key: string; size: number; uploaded?: string }[]
  truncated: boolean
  cursor: string | null
}

export interface Balance {
  provider: string
  source: string
  balance?: number | null
  currency?: string
  error?: string
  hint?: string
  cached?: boolean
  manual?: { value: number | null; note: string; updated_at: string } | null
  billingUrl?: string
  [k: string]: unknown
}

export interface Overview {
  providers: { id: ProviderId; label: string; configured: boolean }[]
  storage: { r2: boolean }
  /** The same aggregates as /api/history/stats, so the shell needs one call. */
  stats: RunStats
  links: { id: string; title: string; url: string; kind: string }[]
}

export interface RunStats {
  runs: number
  with_r2: number
  rated: number
  avg_rating: number | null
  enhancements: number
  loras?: number
  archived?: number
  by_provider: { provider: string; c: number }[]
  by_model: { model: string; c: number }[]
  top_rated_models: { model: string; avg: number; c: number }[]
  spend?: {
    total_usd: number
    runs_with_cost: number
    by_provider: { provider: string; usd: number; c: number }[]
    by_model: { model: string; provider: string; usd: number; c: number }[]
  }
}

/* ── pipeline queue ── */
export interface UpscalerModel {
  provider: ProviderId
  id: string
  name: string
  category: string
  family?: string | null
  group_of?: string | null
  cost: number
  cost_currency: string
  run_count: number
  inputParams: { name: string; kind: string }[]
}

export interface QueueStage {
  provider: ProviderId
  modelId: string
  modelName: string
  inputParam: string
  params: Record<string, unknown>
  /** Sent as the stage's prompt; required by some upscalers. */
  prompt?: string
  /** The stage's schema marks `prompt` as required. */
  promptRequired?: boolean
  cost?: number
  costCurrency?: string
}

export type QueueStatus = 'pending' | 'running' | 'done' | 'error' | 'canceled'

export interface QueueItem {
  id: string
  sourceUrl: string
  stages: QueueStage[]
  status: QueueStatus
  /** The stage being worked on; equals `completedStages` when idle. */
  stageIndex: number
  /** How many stages have produced an output — the resume point. */
  completedStages: number
  /** Outputs per completed stage, so a resumed item never re-submits them. */
  stageOutputs: string[][]
  stageStatus: 'submitting' | 'polling' | null
  /** The in-flight job for `stageIndex`; a reload resumes polling it. */
  requestId: string | null
  outputs: string[]
  r2Keys: string[]
  finalUrl: string | null
  error: string | null
  createdAt: number
  /**
   * Loaded from storage as "was running": another tab may still be driving
   * the job. Display only — the cross-tab lock decides who runs it.
   */
  remote?: boolean
}
