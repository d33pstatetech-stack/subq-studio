-- subq-studio: one D1 database for the whole studio.
-- Replaces the four databases the previous apps used:
--   genai-dashboard, muapi-models, replicate-orchestrator, wavespeed-models
--   plus the shared genai-history.
--
-- Sections:
--   1. Catalog      models + model_params (provider column distinguishes sources)
--   2. History      runs + enhancements + prompt templates + judge verdicts
--   3. LoRA library lora_library + lora_verifications + custom_loras
--   4. Enhancer     llm_config + prompt_guides
--   5. Dashboard    balance_cache + manual_balances

-- ─────────────────────────── 1. Catalog ───────────────────────────
CREATE TABLE IF NOT EXISTS models (
  id TEXT NOT NULL,                  -- "owner/repo[:version]" or provider slug
  provider TEXT NOT NULL,            -- muapi | replicate | wavespeed
  name TEXT NOT NULL,
  description TEXT,
  category TEXT NOT NULL DEFAULT '',
  family TEXT,
  group_of TEXT,                     -- image | video | audio | 3d | text | other
  cost REAL DEFAULT 0,
  cost_currency TEXT DEFAULT 'USD',
  dynamic_pricing INTEGER DEFAULT 0,
  endpoint TEXT NOT NULL DEFAULT '',
  estimate_endpoint TEXT,
  playground_url TEXT,
  llms_txt_url TEXT,
  version_id TEXT,                   -- Replicate pinned latest_version.id
  run_count INTEGER DEFAULT 0,
  is_official INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (provider, id)
);
CREATE INDEX IF NOT EXISTS idx_models_provider ON models(provider);
CREATE INDEX IF NOT EXISTS idx_models_group ON models(group_of);
CREATE INDEX IF NOT EXISTS idx_models_family ON models(family);
CREATE INDEX IF NOT EXISTS idx_models_runs ON models(run_count DESC);

-- Per-model parameter schemas, normalized to {prop: {type, options, required, default, ...}}.
CREATE TABLE IF NOT EXISTS model_params (
  provider TEXT NOT NULL,
  model_id TEXT NOT NULL,
  schema_json TEXT NOT NULL,
  defaults_json TEXT,
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (provider, model_id)
);

-- Catalog provenance per provider, so a refresh is auditable.
CREATE TABLE IF NOT EXISTS catalog_meta (
  provider TEXT PRIMARY KEY,
  last_sync TEXT,
  total_models INTEGER,
  detail_json TEXT NOT NULL DEFAULT '{}'
);

-- ─────────────────────────── 2. History ───────────────────────────
-- Every prompt sent for enhancement.
CREATE TABLE IF NOT EXISTS enhancements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_app TEXT NOT NULL DEFAULT 'studio',  -- kept for old data: muapi|replicate|wavespeed|studio
  kind TEXT NOT NULL DEFAULT 'enhanced',
  raw_prompt TEXT NOT NULL,
  enhanced_prompt TEXT NOT NULL,
  target_provider TEXT NOT NULL DEFAULT '',
  target_model TEXT NOT NULL DEFAULT '',
  params_json TEXT NOT NULL DEFAULT '{}',
  loras_json TEXT NOT NULL DEFAULT '[]',
  llm_provider TEXT NOT NULL DEFAULT '',
  llm_model TEXT NOT NULL DEFAULT '',
  template_version TEXT NOT NULL DEFAULT '',
  retrieval_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_enhancements_model ON enhancements(target_model);
CREATE INDEX IF NOT EXISTS idx_enhancements_created ON enhancements(created_at DESC);

-- Every generation submitted.
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_app TEXT NOT NULL DEFAULT 'studio',
  provider TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  input_json TEXT NOT NULL DEFAULT '{}',
  loras_json TEXT NOT NULL DEFAULT '[]',
  enhancement_id INTEGER REFERENCES enhancements(id),
  external_job_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'submitted',
  output_urls_json TEXT NOT NULL DEFAULT '[]',
  r2_keys_json TEXT NOT NULL DEFAULT '[]',
  rating INTEGER,
  notes TEXT NOT NULL DEFAULT '',
  cost_hint TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_runs_job ON runs(provider, external_job_id);
CREATE INDEX IF NOT EXISTS idx_runs_model ON runs(model);
CREATE INDEX IF NOT EXISTS idx_runs_created ON runs(created_at DESC);

-- Saved prompt templates.
CREATE TABLE IF NOT EXISTS prompt_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family TEXT NOT NULL DEFAULT '',
  task TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  template_text TEXT NOT NULL,
  slots_json TEXT NOT NULL DEFAULT '{}',
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (family, task, version)
);

-- Jev structured-judgment calibration verdicts.
CREATE TABLE IF NOT EXISTS judge_verdicts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL DEFAULT '',
  probability REAL NOT NULL DEFAULT 0,
  elapsed_ms INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- ─────────────────────────── 3. LoRA library ───────────────────────────
CREATE TABLE IF NOT EXISTS lora_library (
  id TEXT PRIMARY KEY,               -- canonical owner/repo or full URL
  name TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'hf',
  repo TEXT NOT NULL DEFAULT '',
  repo_url TEXT NOT NULL DEFAULT '',
  file TEXT NOT NULL DEFAULT '',
  file_url TEXT NOT NULL DEFAULT '',
  file_url_muapi TEXT,
  file_url_replicate TEXT,
  file_url_wavespeed TEXT,
  base_model TEXT NOT NULL DEFAULT '',
  base_family TEXT NOT NULL DEFAULT '',
  pipeline TEXT NOT NULL DEFAULT 'text-to-image',
  triggers_json TEXT NOT NULL DEFAULT '[]',
  nsfw INTEGER NOT NULL DEFAULT 0,
  group_name TEXT NOT NULL DEFAULT 'misc',
  note TEXT NOT NULL DEFAULT '',
  suggested_target TEXT NOT NULL DEFAULT '',
  muapi_model TEXT NOT NULL DEFAULT '',
  replicate_model TEXT NOT NULL DEFAULT '',
  wavespeed_model TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_lora_library_group ON lora_library(group_name);
CREATE INDEX IF NOT EXISTS idx_lora_library_family ON lora_library(base_family);
CREATE INDEX IF NOT EXISTS idx_lora_library_nsfw ON lora_library(nsfw);

CREATE TABLE IF NOT EXISTS lora_verifications (
  lora_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  provider TEXT NOT NULL,             -- muapi|replicate|wavespeed
  job_id TEXT,
  ran_at TEXT,
  PRIMARY KEY (lora_id, model_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_lora_verifications_lora ON lora_verifications(lora_id);
CREATE INDEX IF NOT EXISTS idx_lora_verifications_model ON lora_verifications(model_id);

CREATE TABLE IF NOT EXISTS custom_loras (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,              -- hf | civitai
  repo TEXT NOT NULL,
  name TEXT NOT NULL,
  file TEXT NOT NULL DEFAULT '',
  repo_url TEXT NOT NULL DEFAULT '',
  file_url TEXT NOT NULL DEFAULT '',
  base_model TEXT NOT NULL DEFAULT '',
  pipeline TEXT NOT NULL DEFAULT 'text-to-image',
  triggers_json TEXT NOT NULL DEFAULT '[]',
  formats_json TEXT NOT NULL DEFAULT '{}',
  version_note TEXT NOT NULL DEFAULT '',
  nsfw INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'ui',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(source, repo, file)
);

-- ─────────────────────────── 4. Enhancer ───────────────────────────
CREATE TABLE IF NOT EXISTS llm_config (
  id INTEGER PRIMARY KEY CHECK(id=1),
  json TEXT NOT NULL,
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS prompt_guides (
  guide_key TEXT PRIMARY KEY,        -- "<modality>/<family>/<tab>"
  group_id TEXT NOT NULL DEFAULT '',
  model_family TEXT NOT NULL DEFAULT '',
  model_label TEXT NOT NULL DEFAULT '',
  version_label TEXT NOT NULL DEFAULT '',
  tab_index INTEGER NOT NULL DEFAULT 0,
  modality TEXT NOT NULL DEFAULT 'image',
  title TEXT NOT NULL DEFAULT '',
  source_file TEXT NOT NULL DEFAULT '',
  pairs INTEGER,
  principle_md TEXT NOT NULL DEFAULT '',
  structure_md TEXT NOT NULL DEFAULT '',
  enhancer_md TEXT NOT NULL DEFAULT '',
  summary_md TEXT NOT NULL DEFAULT '',
  syntax_json TEXT NOT NULL DEFAULT '{}',
  length_json TEXT NOT NULL DEFAULT '{}',
  include_json TEXT NOT NULL DEFAULT '[]',
  avoid_json TEXT NOT NULL DEFAULT '[]',
  settings_json TEXT NOT NULL DEFAULT '{}',
  mistakes_json TEXT NOT NULL DEFAULT '[]',
  sources_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_prompt_guides_family ON prompt_guides(model_family, modality);

-- Legacy per-app prompt table (kept so pre-merge rows are never lost).
CREATE TABLE IF NOT EXISTS prompts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL DEFAULT 'enhanced',
  prompt TEXT NOT NULL,
  enhanced TEXT,
  model_id TEXT,
  params_json TEXT,
  llm_provider TEXT,
  llm_model TEXT,
  created_at DATETIME DEFAULT CURRENT_TIMESTAMP
);

-- ─────────────────────────── 5. Dashboard ───────────────────────────
CREATE TABLE IF NOT EXISTS balance_cache (
  provider TEXT PRIMARY KEY,
  json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS manual_balances (
  provider TEXT PRIMARY KEY,
  value REAL,
  note TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
