import { archiveUrl, updateRun } from './http.js';

export function storedList(value) {
  try { const list = JSON.parse(value || '[]'); return Array.isArray(list) ? list : []; } catch { return []; }
}

export function storedRun(env, provider, job) {
  return env.DB.prepare('SELECT status, model, output_urls_json, r2_keys_json FROM runs WHERE provider = ? AND external_job_id = ? ORDER BY id DESC LIMIT 1')
    .bind(provider, job).first();
}

export async function archiveOutputs(env, provider, model, jobId, urls, allUrls = urls, oldKeys = []) {
  const saved = [], errors = [], keys = [...oldKeys];
  for (const [i, url] of urls.entries()) {
    const slot = allUrls[i] === url ? i : allUrls.indexOf(url);
    if (slot < 0) { errors.push({ url, error: 'Not an output of this job' }); continue; }
    try {
      const key = keys[slot];
      const existing = key ? await env.MEDIA.head(key) : null;
      const asset = existing?.size ? { key, size: existing.size, contentType: existing.httpMetadata?.contentType } :
        await archiveUrl(env, { url, provider, model, jobId, index: slot });
      saved.push({ ...asset, index: i });
      keys[slot] = asset.key;
    } catch (e) {
      errors.push({ url, error: String(e?.message || e).slice(0, 200) });
    }
  }
  if (jobId && saved.length) await updateRun(env, provider, jobId, { r2_keys: keys }, { respectTerminal: true });
  return { saved, errors, archived: saved.length > 0 };
}

/** Shared terminal processing for the foreground poll and scheduled sweep. */
export async function recordTerminalRun(env, provider, jobId, res) {
  const outputs = res.outputs || [];
  await updateRun(env, provider, jobId, { status: res.status, ...(outputs.length && { output_urls: outputs }) }, { respectTerminal: true });
  if (res.status !== 'completed' || !outputs.length || !env.MEDIA || !env.DB) return;
  const run = await storedRun(env, provider, jobId);
  if (run?.status !== 'completed') return;
  const result = await archiveOutputs(env, provider, run.model, jobId, outputs, outputs, storedList(run.r2_keys_json));
  if (result.errors.length) console.warn('automatic archive incomplete', { provider, job: jobId, errors: result.errors.map((x) => x.error) });
}
