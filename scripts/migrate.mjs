#!/usr/bin/env node
/**
 * Migration runner: applies every numbered file in migrations/ in order and
 * records each one in a `schema_migrations` ledger, so the "additive numbered
 * migrations" convention in AGENTS.md can actually be applied (and re-running is
 * a no-op instead of a duplicate-column error).
 *
 *   node scripts/migrate.mjs --local             # local D1 (wrangler dev)
 *   node scripts/migrate.mjs --remote            # the deployed database
 *   node scripts/migrate.mjs --status [--local]  # ledger + pending files
 *   node scripts/migrate.mjs --dry-run           # plan only, no database access
 *   node scripts/migrate.mjs --database NAME     # override the D1 database
 *
 * The core is exported so tests can drive it against a node:sqlite D1 shim
 * instead of shelling out to wrangler.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, '..');
export const MIGRATIONS_DIR = join(ROOT, 'migrations');

export const LEDGER_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
  filename TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

const sha256 = (text) => createHash('sha256').update(String(text), 'utf8').digest('hex');

/** Numeric-first ordering, so 0010 sorts after 0009 and not after 0001. */
function byNumber(a, b) {
  const na = parseInt(a, 10);
  const nb = parseInt(b, 10);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b);
}

/** Every numbered migration file, in apply order. */
export function listMigrations(dir = MIGRATIONS_DIR) {
  return readdirSync(dir)
    .filter((f) => /^\d+.*\.sql$/i.test(f))
    .sort(byNumber)
    .map((filename) => {
      const sql = readFileSync(join(dir, filename), 'utf8');
      return { filename, path: join(dir, filename), sql, checksum: sha256(sql) };
    });
}

/** Split the files into pending / already-applied / drifted. */
export function planMigrations(files, applied = new Map()) {
  const pending = [];
  const skipped = [];
  const drifted = [];
  for (const f of files) {
    const checksum = applied.get(f.filename);
    if (checksum === undefined) pending.push(f);
    else {
      skipped.push(f);
      if (checksum !== f.checksum) drifted.push(f);
    }
  }
  return { pending, skipped, drifted };
}

/**
 * Apply the pending migrations.
 *
 * @param {object} io
 * @param {(sql: string) => Promise<Array<object>>} io.query   run SQL, return rows (SELECT)
 * @param {(file: {path: string, sql: string}) => Promise<void>} io.applyFile  run a whole file
 * @param {string} [io.dir]
 * @param {(msg: string) => void} [io.log]
 * @param {boolean} [io.dryRun]
 * @returns {Promise<{applied: string[], skipped: string[], drifted: string[]}>}
 */
export async function runMigrations({ query, applyFile, dir = MIGRATIONS_DIR, log = () => {}, dryRun = false }) {
  if (typeof query !== 'function' || typeof applyFile !== 'function') {
    throw new Error('runMigrations needs a query(sql) and an applyFile(file) implementation');
  }
  const files = listMigrations(dir);
  if (!files.length) throw new Error(`no numbered migrations found in ${dir}`);
  if (dryRun) {
    log(`dry run: ${files.length} migration file(s) in ${dir}`);
    for (const f of files) log(`  would apply ${f.filename} (${f.checksum.slice(0, 12)})`);
    return { applied: [], skipped: [], drifted: [], planned: files.map((f) => f.filename) };
  }
  await query(LEDGER_DDL);
  const rows = await query('SELECT filename, checksum FROM schema_migrations');
  const applied = new Map((rows || []).map((r) => [String(r.filename), String(r.checksum)]));
  const { pending, skipped, drifted } = planMigrations(files, applied);

  for (const f of skipped) log(`skip    ${f.filename} (already applied)`);
  for (const f of drifted) {
    log(`WARNING ${f.filename} changed after it was applied (ledger ${String(applied.get(f.filename)).slice(0, 12)} != file ${f.checksum.slice(0, 12)}); add a new migration instead of editing it`);
  }
  for (const f of pending) {
    log(`apply   ${f.filename}`);
    await applyFile(f);
    await query(`INSERT OR REPLACE INTO schema_migrations (filename, checksum, applied_at) VALUES ('${f.filename.replace(/'/g, "''")}', '${f.checksum}', datetime('now'))`);
  }
  if (!pending.length) log('database is up to date');
  return { applied: pending.map((f) => f.filename), skipped: skipped.map((f) => f.filename), drifted: drifted.map((f) => f.filename) };
}

/* ─────────────────────────── wrangler-backed CLI ─────────────────────────── */

function wrangler(args) {
  // Prefer the locally installed wrangler entry script and spawn it with node
  // directly. Going through `npx` with shell:true breaks argument quoting on
  // Windows (multi-word SQL arrives as separate argv tokens), which made every
  // remote migration fail before it reached D1.
  const local = join(ROOT, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
  const r = existsSync(local)
    ? spawnSync(process.execPath, [local, ...args], { cwd: ROOT, encoding: 'utf8' })
    : spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['wrangler', ...args], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    throw new Error(`wrangler ${args.join(' ')} failed (exit ${r.status}):\n${String(r.stderr || r.stdout || '').trim().slice(0, 1200)}`);
  }
  return String(r.stdout || '');
}

/** Rows out of `wrangler d1 execute --json`, or null when the output is unusable. */
export function parseWranglerJson(stdout) {
  const text = String(stdout || '').trim();
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  let data;
  try { data = JSON.parse(text.slice(start)); } catch { return null; }
  const first = Array.isArray(data) ? data[0] : data;
  if (first && Array.isArray(first.results)) return first.results;
  if (Array.isArray(data) && data.every((r) => r && typeof r === 'object' && !('results' in r))) return data;
  return null;
}

function parseArgs(argv) {
  const out = { local: false, remote: false, status: false, dryRun: false, database: 'subq-studio' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--local') out.local = true;
    else if (a === '--remote') out.remote = true;
    else if (a === '--status') out.status = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--database') out.database = String(argv[++i] || out.database);
    else if (a.startsWith('--database=')) out.database = a.slice('--database='.length);
    else if (a === '--help' || a === '-h') out.help = true;
  }
  if (!out.local && !out.remote && !out.dryRun) out.local = true; // safe default
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node scripts/migrate.mjs [--local|--remote] [--status] [--dry-run] [--database NAME]');
    return;
  }
  const target = args.remote ? '--remote' : '--local';
  const query = async (sql) => {
    const out = wrangler(['d1', 'execute', args.database, target, '--json', '--command', sql]);
    const rows = parseWranglerJson(out);
    // Never guess: an unreadable ledger would re-apply every migration.
    if (rows === null) throw new Error(`could not read the result of:\n${sql}\n${out.slice(0, 600)}`);
    return rows;
  };
  const applyFile = async (file) => { wrangler(['d1', 'execute', args.database, target, `--file=${file.path}`]); };

  if (args.status) {
    const files = listMigrations();
    await query(LEDGER_DDL);
    const rows = await query('SELECT filename, checksum, applied_at FROM schema_migrations ORDER BY filename');
    const applied = new Map(rows.map((r) => [String(r.filename), String(r.checksum)]));
    const plan = planMigrations(files, applied);
    for (const f of files) {
      const at = rows.find((r) => r.filename === f.filename);
      console.log(`${at ? 'applied' : 'PENDING'}  ${f.filename}${at ? `  (${at.applied_at})` : ''}`);
    }
    console.log(`${plan.pending.length} pending, ${plan.skipped.length} applied`);
    return;
  }

  const result = await runMigrations({ query, applyFile, dryRun: args.dryRun, log: (m) => console.log(m) });
  console.log(`applied ${result.applied.length} migration(s)`);
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });
}
