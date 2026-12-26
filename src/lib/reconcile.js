import { getProvider } from './providers.js';
import { TERMINAL } from './status.js';
import { recordTerminalRun } from './run-archive.js';

// Claim a small batch atomically. The claim is the only write a sweep spends
// per run: it also sets the next check (frequent for a fresh job, slower for
// a long one), so a job that is still running costs one row per sweep.
const DUE = `SELECT id FROM runs
  WHERE source_app = 'studio' AND external_job_id <> ''
    AND status IN ('submitted', 'queued', 'processing', 'completed')
    AND created_at >= datetime('now', '-2 hours')
    AND (next_archive_check_at IS NULL OR next_archive_check_at <= datetime('now'))
    AND (status <> 'completed' OR NOT EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(output_urls_json) THEN output_urls_json ELSE '[]' END)
    ) OR EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(output_urls_json) THEN output_urls_json ELSE '[]' END) output
      LEFT JOIN json_each(CASE WHEN json_valid(r2_keys_json) THEN r2_keys_json ELSE '[]' END) asset ON asset.key = output.key
      WHERE coalesce(asset.value, '') = ''
    ))
  ORDER BY coalesce(next_archive_check_at, created_at), id LIMIT 3`;

const CLAIM = `UPDATE runs SET next_archive_check_at = CASE
    WHEN created_at >= datetime('now', '-15 minutes') THEN datetime('now', '+1 minute')
    ELSE datetime('now', '+5 minutes') END
  WHERE id IN (${DUE}) RETURNING id, provider, external_job_id, status`;

export async function reconcileRuns(env) {
  if (!env.DB || !env.MEDIA) return;
  const { results } = await env.DB.prepare(CLAIM).all();

  // Process serially to avoid buffering several multipart uploads at once.
  for (const run of results) {
    const provider = getProvider(run.provider);
    if (!provider?.apiKey(env)) continue;
    try {
      const signal = AbortSignal.timeout(15_000);
      const res = await provider.poll(env, run.external_job_id, { signal });
      if (TERMINAL.has(res.status) && (run.status !== 'completed' || res.status === 'completed')) {
        await recordTerminalRun(env, provider.id, run.external_job_id, res);
      }
    } catch (err) {
      console.warn('scheduled job check failed', { provider: provider.id, job: run.external_job_id, error: err?.name || 'Error' });
    }
  }
}
