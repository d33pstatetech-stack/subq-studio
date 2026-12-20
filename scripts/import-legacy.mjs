#!/usr/bin/env node
/**
 * Legacy import: fold the six pre-consolidation D1 databases into the
 * subq-studio schema, and seed the two tables that ship empty.
 *
 * It is a pure file-to-file transform — **no network access, no wrangler
 * invocation** — so it can run anywhere and be reviewed before anything
 * touches a database:
 *
 *   1. export each legacy database (see README "Legacy import")
 *   2. node scripts/import-legacy.mjs --from ./legacy-exports --out ./legacy-import.sql
 *   3. npx wrangler d1 execute subq-studio --remote --file=legacy-import.sql
 *
 * Every statement is INSERT OR REPLACE / INSERT OR IGNORE, so running the
 * import twice is a no-op rather than a duplicate-key error.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GUIDE_SEEDS, LORA_SEEDS } from './seed-data.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..');

/* ─────────────────────────── SQL parsing ─────────────────────────── */

const skipWs = (s, i) => { while (i < s.length && /\s/.test(s[i])) i++; return i; };

/** One literal value starting at i. Blobs become null (media is not imported). */
function parseValue(sql, i) {
  const c = sql[i];
  if (c === "'") {
    let out = '';
    i++;
    while (i < sql.length) {
      if (sql[i] === "'") {
        if (sql[i + 1] === "'") { out += "'"; i += 2; continue; }
        i++;
        break;
      }
      out += sql[i++];
    }
    return { value: out, next: i };
  }
  if ((c === 'x' || c === 'X') && sql[i + 1] === "'") {
    const end = sql.indexOf("'", i + 2);
    return { value: null, next: end < 0 ? sql.length : end + 1 };
  }
  let j = i;
  while (j < sql.length && !/[,)\s]/.test(sql[j])) j++;
  const token = sql.slice(i, j);
  if (/^null$/i.test(token)) return { value: null, next: j };
  if (/^-?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(token)) return { value: Number(token), next: j };
  return { value: token, next: j };
}

function parseTuple(sql, i) {
  const values = [];
  i++; // opening paren
  for (;;) {
    i = skipWs(sql, i);
    if (sql[i] === ')') { i++; break; }
    const parsed = parseValue(sql, i);
    values.push(parsed.value);
    i = skipWs(sql, parsed.next);
    if (sql[i] === ',') { i++; continue; }
    if (sql[i] === ')') { i++; break; }
    break;
  }
  return { values, next: i };
}

/**
 * Every `INSERT INTO table (cols) VALUES (…),(…);` in a `wrangler d1 export`
 * dump. Statements without an explicit column list are skipped (they cannot be
 * mapped safely) and reported by the caller.
 */
export function parseInserts(sql) {
  const out = [];
  const re = /INSERT\s+(?:OR\s+[A-Za-z]+\s+)?INTO\s+["'`[]?([A-Za-z0-9_]+)["'`\]]?\s*\(([^)]*)\)\s*VALUES/gi;
  let m;
  while ((m = re.exec(sql))) {
    const table = m[1];
    const columns = m[2].split(',').map((s) => s.trim().replace(/^["'`[]|["'`\]]$/g, '')).filter(Boolean);
    let i = re.lastIndex;
    const rows = [];
    for (;;) {
      i = skipWs(sql, i);
      if (sql[i] !== '(') break;
      const { values, next } = parseTuple(sql, i);
      rows.push(values);
      i = skipWs(sql, next);
      if (sql[i] === ',') { i++; continue; }
      break;
    }
    if (rows.length) out.push({ table, columns, rows });
    re.lastIndex = i;
  }
  return out;
}

/* ─────────────────────────── mapping ─────────────────────────── */

const json = (v) => { try { JSON.parse(v); return String(v); } catch { return null; } };
const asJsonArray = (v) => {
  if (v == null) return '[]';
  const s = String(v).trim();
  if (!s) return '[]';
  if (json(s)) return s;
  return JSON.stringify([s]);
};
const asJsonObject = (v) => {
  if (v == null) return '{}';
  const s = String(v).trim();
  if (!s) return '{}';
  return json(s) ? s : JSON.stringify({ value: s });
};
const asInt = (v) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
};
const asBool = (v) => (v === true || v === 1 || v === '1' || /^(true|yes|y)$/i.test(String(v)) ? 1 : 0);
const asText = (v, max = 2000) => (v == null ? '' : String(v).slice(0, max));

/** The shared run-status vocabulary (mirrors src/lib/providers.js). */
export function normalizeLegacyStatus(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s) return 'submitted';
  if (s === 'submitted' || s === 'submitting') return 'submitted';
  if (['completed', 'succeeded', 'success', 'done', 'finished'].includes(s)) return 'completed';
  if (['failed', 'error', 'failure', 'save_failed'].includes(s)) return 'failed';
  if (['canceled', 'cancelled'].includes(s)) return 'canceled';
  if (['queued', 'starting', 'created', 'pending'].includes(s)) return 'queued';
  return 'processing';
}

/** Target column -> candidate legacy columns (+ an optional coercion). */
const COLUMN_MAPS = {
  models: {
    required: ['id'],
    columns: {
      id: ['id', 'model_id', 'slug', 'name'],
      name: ['name', 'title', 'display_name', 'id'],
      description: ['description', 'desc', 'summary'],
      category: ['category', 'type'],
      family: ['family', 'base_model'],
      group_of: ['group_of', 'group', 'modality', 'type'],
      cost: ['cost', 'price', 'base_price', 'cost_usd'],
      cost_currency: ['cost_currency', 'currency'],
      dynamic_pricing: ['dynamic_pricing'],
      endpoint: ['endpoint', 'api_path', 'path'],
      estimate_endpoint: ['estimate_endpoint'],
      playground_url: ['playground_url', 'playground', 'url'],
      llms_txt_url: ['llms_txt_url'],
      version_id: ['version_id', 'version', 'latest_version_id'],
      run_count: ['run_count', 'runs', 'popularity'],
      is_official: ['is_official', 'official'],
    },
    coerce: { cost: (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; }, dynamic_pricing: asBool, run_count: (v) => asInt(v) ?? 0, is_official: asBool, description: (v) => asText(v, 500), name: (v) => asText(v, 300), id: (v) => asText(v, 300) },
  },
  model_params: {
    required: ['model_id', 'schema_json'],
    columns: {
      model_id: ['model_id', 'id', 'model'],
      schema_json: ['schema_json', 'schema', 'params_json', 'request_schema'],
      defaults_json: ['defaults_json', 'defaults'],
    },
    coerce: { schema_json: asJsonObject, defaults_json: asJsonObject },
  },
  runs: {
    required: ['model'],
    columns: {
      source_app: ['source_app', 'app', 'origin'],
      provider: ['provider', 'app', 'source'],
      model: ['model', 'model_id', 'model_name'],
      input_json: ['input_json', 'input', 'params_json', 'params'],
      loras_json: ['loras_json', 'loras'],
      enhancement_id: ['enhancement_id'],
      external_job_id: ['external_job_id', 'job_id', 'request_id', 'prediction_id', 'task_id'],
      status: ['status', 'state'],
      output_urls_json: ['output_urls_json', 'output_urls', 'outputs', 'output'],
      r2_keys_json: ['r2_keys_json', 'r2_keys', 'keys'],
      rating: ['rating', 'stars'],
      notes: ['notes', 'note'],
      cost_hint: ['cost_hint', 'cost'],
      created_at: ['created_at', 'created', 'timestamp'],
      updated_at: ['updated_at', 'updated'],
    },
    coerce: {
      input_json: asJsonObject, loras_json: asJsonObject, output_urls_json: asJsonArray, r2_keys_json: asJsonArray,
      status: normalizeLegacyStatus, rating: (v) => { const n = asInt(v); return n && n >= 1 && n <= 5 ? n : null; },
      notes: (v) => asText(v, 2000), cost_hint: (v) => asText(v, 200),
      source_app: (v) => asText(v, 40) || 'legacy', provider: (v) => asText(v, 40), model: (v) => asText(v, 300),
      external_job_id: (v) => asText(v, 200),
    },
  },
  enhancements: {
    required: ['raw_prompt', 'enhanced_prompt'],
    columns: {
      source_app: ['source_app', 'app', 'origin'],
      kind: ['kind', 'type'],
      raw_prompt: ['raw_prompt', 'prompt', 'raw'],
      enhanced_prompt: ['enhanced_prompt', 'enhanced', 'result'],
      target_provider: ['target_provider', 'provider'],
      target_model: ['target_model', 'model', 'model_id'],
      params_json: ['params_json', 'params'],
      loras_json: ['loras_json', 'loras'],
      llm_provider: ['llm_provider'],
      llm_model: ['llm_model'],
      template_version: ['template_version', 'version'],
      retrieval_refs_json: ['retrieval_refs_json', 'retrieval_refs'],
      created_at: ['created_at', 'created', 'timestamp'],
    },
    coerce: {
      params_json: asJsonObject, loras_json: asJsonObject, retrieval_refs_json: asJsonArray,
      source_app: (v) => asText(v, 40) || 'legacy', kind: (v) => asText(v, 40) || 'enhanced',
      raw_prompt: (v) => asText(v, 20000), enhanced_prompt: (v) => asText(v, 20000),
      target_provider: (v) => asText(v, 40), target_model: (v) => asText(v, 300),
      llm_provider: (v) => asText(v, 300), llm_model: (v) => asText(v, 300), template_version: (v) => asText(v, 100),
    },
  },
  lora_library: {
    required: ['id'],
    columns: {
      id: ['id', 'lora_id', 'repo'],
      name: ['name', 'title'],
      source: ['source'],
      repo: ['repo', 'repo_id'],
      repo_url: ['repo_url', 'url', 'html_url'],
      file: ['file', 'filename'],
      file_url: ['file_url', 'download_url'],
      file_url_muapi: ['file_url_muapi'],
      file_url_replicate: ['file_url_replicate'],
      file_url_wavespeed: ['file_url_wavespeed'],
      base_model: ['base_model', 'baseModel'],
      base_family: ['base_family', 'family'],
      pipeline: ['pipeline'],
      triggers_json: ['triggers_json', 'triggers', 'trained_words'],
      nsfw: ['nsfw'],
      group_name: ['group_name', 'group', 'category'],
      note: ['note', 'notes', 'description'],
      suggested_target: ['suggested_target', 'target_model'],
      muapi_model: ['muapi_model'],
      replicate_model: ['replicate_model'],
      wavespeed_model: ['wavespeed_model'],
    },
    coerce: {
      id: (v) => asText(v, 300), name: (v) => asText(v, 300), source: (v) => asText(v, 20) || 'hf',
      repo: (v) => asText(v, 300), repo_url: (v) => asText(v, 500), file: (v) => asText(v, 300),
      file_url: (v) => asText(v, 1000), base_model: (v) => asText(v, 300), base_family: (v) => asText(v, 120),
      pipeline: (v) => asText(v, 60) || 'text-to-image', triggers_json: asJsonArray, nsfw: asBool,
      group_name: (v) => asText(v, 80) || 'misc', note: (v) => asText(v, 1000), suggested_target: (v) => asText(v, 300),
    },
  },
  lora_verifications: {
    required: ['lora_id', 'model_id'],
    columns: {
      lora_id: ['lora_id', 'lora'],
      model_id: ['model_id', 'model'],
      provider: ['provider', 'app'],
      job_id: ['job_id', 'request_id'],
      ran_at: ['ran_at', 'created_at'],
    },
    coerce: { lora_id: (v) => asText(v, 300), model_id: (v) => asText(v, 300), provider: (v) => asText(v, 40), job_id: (v) => asText(v, 200) },
  },
  custom_loras: {
    required: ['repo', 'name'],
    columns: {
      source: ['source'], repo: ['repo'], name: ['name', 'title'], file: ['file', 'filename'],
      repo_url: ['repo_url', 'url'], file_url: ['file_url', 'download_url'], base_model: ['base_model'],
      pipeline: ['pipeline'], triggers_json: ['triggers_json', 'triggers'], formats_json: ['formats_json', 'formats'],
      version_note: ['version_note'], nsfw: ['nsfw'], created_by: ['created_by'],
    },
    coerce: {
      source: (v) => asText(v, 20) || 'hf', repo: (v) => asText(v, 300), name: (v) => asText(v, 200),
      file: (v) => asText(v, 200), repo_url: (v) => asText(v, 500), file_url: (v) => asText(v, 1000),
      base_model: (v) => asText(v, 200), pipeline: (v) => asText(v, 60) || 'text-to-image',
      triggers_json: asJsonArray, formats_json: asJsonObject, version_note: (v) => asText(v, 200),
      nsfw: asBool, created_by: (v) => asText(v, 40) || 'legacy-import',
    },
  },
  prompt_guides: {
    required: ['guide_key'],
    columns: {
      guide_key: ['guide_key'], group_id: ['group_id'], model_family: ['model_family', 'family'],
      model_label: ['model_label'], version_label: ['version_label'], tab_index: ['tab_index'],
      modality: ['modality'], title: ['title'], source_file: ['source_file'], pairs: ['pairs'],
      principle_md: ['principle_md'], structure_md: ['structure_md'], enhancer_md: ['enhancer_md'],
      summary_md: ['summary_md'], syntax_json: ['syntax_json'], length_json: ['length_json'],
      include_json: ['include_json'], avoid_json: ['avoid_json'], settings_json: ['settings_json'],
      mistakes_json: ['mistakes_json'], sources_json: ['sources_json'],
    },
    coerce: {
      guide_key: (v) => asText(v, 120), group_id: (v) => asText(v, 80), model_family: (v) => asText(v, 80),
      model_label: (v) => asText(v, 200), version_label: (v) => asText(v, 120), tab_index: (v) => asInt(v) ?? 0,
      modality: (v) => asText(v, 20) || 'image', title: (v) => asText(v, 300), source_file: (v) => asText(v, 300),
      pairs: (v) => asInt(v), principle_md: (v) => asText(v, 20000), structure_md: (v) => asText(v, 20000),
      enhancer_md: (v) => asText(v, 20000), summary_md: (v) => asText(v, 20000),
      syntax_json: asJsonObject, length_json: asJsonObject, include_json: asJsonArray,
      avoid_json: asJsonArray, settings_json: asJsonObject, mistakes_json: asJsonArray, sources_json: asJsonArray,
    },
  },
  balance_cache: {
    required: ['provider', 'json'],
    columns: { provider: ['provider'], json: ['json', 'data', 'payload'], updated_at: ['updated_at', 'created_at'] },
    coerce: { provider: (v) => asText(v, 40), json: asJsonObject },
  },
  manual_balances: {
    required: ['provider'],
    columns: { provider: ['provider'], value: ['value', 'balance'], note: ['note', 'notes'], updated_at: ['updated_at', 'created_at'] },
    coerce: { provider: (v) => asText(v, 40), value: (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; }, note: (v) => asText(v, 500) },
  },
};

/** Legacy export file -> legacy tables -> target tables. */
export const SOURCES = [
  { file: 'muapi-models.sql', label: 'MuAPI catalog', maps: [{ from: ['models', 'model_catalog'], to: 'models', fixed: { provider: 'muapi' } }, { from: ['model_params', 'model_schemas', 'schemas'], to: 'model_params', fixed: { provider: 'muapi' } }] },
  { file: 'replicate-orchestrator.sql', label: 'Replicate catalog', maps: [{ from: ['models', 'model_catalog'], to: 'models', fixed: { provider: 'replicate' } }, { from: ['model_params', 'model_schemas', 'schemas'], to: 'model_params', fixed: { provider: 'replicate' } }] },
  { file: 'wavespeed-models.sql', label: 'WaveSpeed catalog', maps: [{ from: ['models', 'model_catalog'], to: 'models', fixed: { provider: 'wavespeed' } }, { from: ['model_params', 'model_schemas', 'schemas'], to: 'model_params', fixed: { provider: 'wavespeed' } }] },
  { file: 'genai-history.sql', label: 'Shared history', maps: [{ from: ['runs', 'generations', 'history'], to: 'runs' }, { from: ['enhancements', 'prompts', 'prompt_history'], to: 'enhancements' }] },
  {
    file: 'genai-dashboard.sql',
    label: 'Dashboard (LoRAs, guides, balances)',
    maps: [
      { from: ['lora_library', 'loras'], to: 'lora_library' },
      { from: ['lora_verifications', 'verifications'], to: 'lora_verifications' },
      { from: ['custom_loras'], to: 'custom_loras' },
      { from: ['prompt_guides', 'guides'], to: 'prompt_guides' },
      { from: ['balance_cache'], to: 'balance_cache' },
      { from: ['manual_balances'], to: 'manual_balances' },
    ],
  },
  { file: 'lora-studio-models.sql', label: 'LoRA studio', maps: [{ from: ['lora_library', 'loras', 'models'], to: 'lora_library' }, { from: ['custom_loras'], to: 'custom_loras' }, { from: ['lora_verifications', 'verifications'], to: 'lora_verifications' }] },
];

/** Row -> { columns, values } for the target table, or null when unusable. */
export function mapRow(row, spec, fixed = {}) {
  const out = {};
  for (const [target, candidates] of Object.entries(spec.columns)) {
    for (const c of candidates) {
      if (Object.prototype.hasOwnProperty.call(row, c) && row[c] !== null && row[c] !== undefined) {
        const coerce = spec.coerce && spec.coerce[target];
        out[target] = coerce ? coerce(row[c]) : row[c];
        break;
      }
    }
  }
  for (const [k, v] of Object.entries(fixed)) out[k] = v;
  for (const req of spec.required || []) {
    if (out[req] === undefined || out[req] === null || out[req] === '') return null;
  }
  return out;
}

function sqlValue(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  return `'${String(v).replace(/'/g, "''")}'`;
}

function insertStatement(table, row, mode = 'REPLACE') {
  const columns = Object.keys(row);
  return `INSERT OR ${mode} INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map((c) => sqlValue(row[c])).join(', ')});`;
}

/**
 * Build the whole import.
 * @returns {{sql: string, report: object}}
 */
export function buildImport({ from = null, seeds = true, extraLoras = [] } = {}) {
  const report = { sources: [], seeds: { lora_library: 0, prompt_guides: 0 }, statements: 0, skippedRows: 0 };
  const statements = [];
  const seen = new Set();

  if (from) {
    let files = [];
    try { files = readdirSync(from); } catch { files = []; }
    for (const source of SOURCES) {
      const path = join(from, source.file);
      if (!files.includes(source.file)) { report.sources.push({ file: source.file, status: 'missing' }); continue; }
      const sql = readFileSync(path, 'utf8');
      const inserts = parseInserts(sql);
      const byTable = new Map();
      for (const ins of inserts) {
        if (!byTable.has(ins.table)) byTable.set(ins.table, []);
        byTable.get(ins.table).push(ins);
      }
      for (const map of source.maps) {
        const matches = map.from.map((t) => byTable.get(t)).find(Boolean);
        if (!matches) continue;
        let rows = 0;
        for (const ins of matches) {
          for (const values of ins.rows) {
            const row = {};
            ins.columns.forEach((c, i) => { row[c] = values[i]; });
            const mapped = mapRow(row, COLUMN_MAPS[map.to], map.fixed || {});
            if (!mapped) { report.skippedRows += 1; continue; }
            const key = `${map.to}:${JSON.stringify(mapped)}`;
            if (seen.has(key)) continue; // the same row twice in one export
            seen.add(key);
            statements.push(insertStatement(map.to, mapped));
            rows += 1;
          }
        }
        report.sources.push({ file: source.file, label: source.label, from: map.from.find((t) => byTable.has(t)), to: map.to, rows });
      }
    }
  } else {
    report.sources.push({ status: 'no --from directory: seeds only' });
  }

  if (seeds) {
    for (const g of GUIDE_SEEDS) { statements.push(insertStatement('prompt_guides', g)); report.seeds.prompt_guides += 1; }
    for (const l of [...LORA_SEEDS, ...extraLoras]) { statements.push(insertStatement('lora_library', l)); report.seeds.lora_library += 1; }
  }

  report.statements = statements.length;
  const header = [
    '-- subq-studio legacy import (generated by scripts/import-legacy.mjs)',
    '-- Safe to apply twice: every statement is INSERT OR REPLACE.',
    '-- Apply with: npx wrangler d1 execute subq-studio --remote --file=legacy-import.sql',
    '',
  ].join('\n');
  return { sql: `${header}${statements.join('\n')}\n`, report };
}

function parseArgs(argv) {
  const out = { from: null, out: join(ROOT, 'legacy-import.sql'), seeds: true, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') out.from = resolve(String(argv[++i] || ''));
    else if (a.startsWith('--from=')) out.from = resolve(a.slice(7));
    else if (a === '--out') out.out = resolve(String(argv[++i] || out.out));
    else if (a.startsWith('--out=')) out.out = resolve(a.slice(6));
    else if (a === '--no-seeds') out.seeds = false;
    else if (a === '--seeds-only') out.from = null;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node scripts/import-legacy.mjs [--from DIR] [--out FILE] [--seeds-only] [--no-seeds] [--dry-run]');
    return;
  }
  const { sql, report } = buildImport({ from: args.from, seeds: args.seeds });
  for (const s of report.sources) {
    if (s.status) console.log(`- ${s.file || ''} ${s.status}`);
    else console.log(`- ${s.file} (${s.label}): ${s.from} -> ${s.to}: ${s.rows} row(s)`);
  }
  console.log(`- seeds: ${report.seeds.prompt_guides} prompt guide(s), ${report.seeds.lora_library} LoRA entr(y/ies)`);
  console.log(`- ${report.statements} statement(s), ${report.skippedRows} unusable row(s) skipped`);
  if (args.dryRun) { console.log('dry run: nothing written'); return; }
  mkdirSync(dirname(args.out), { recursive: true });
  writeFileSync(args.out, sql, 'utf8');
  console.log(`wrote ${args.out}`);
  console.log('apply with:');
  console.log(`  npx wrangler d1 execute subq-studio --local  --file=${args.out}`);
  console.log(`  npx wrangler d1 execute subq-studio --remote --file=${args.out}`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) main();
