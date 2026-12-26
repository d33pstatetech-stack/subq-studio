import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { applyMigrations, createCtx, createEnv, req, withFetch } from './helpers/bindings.js';
import { extractMuapiOutputs } from '../src/lib/providers/muapi.js';
import { replicate } from '../src/lib/providers/replicate.js';
import { mediaInputParams } from '../src/lib/params.js';
import { putStream, readJson } from '../src/lib/http.js';
import { listMigrations, planMigrations, runMigrations } from '../scripts/migrate.mjs';

function openEnv(overrides = {}) {
  const env = createEnv({ AUTH_MODE: 'open', ...overrides });
  applyMigrations(env.DB);
  return env;
}

async function call(env, path, init = {}) {
  const ctx = createCtx();
  const res = await worker.fetch(req(path, init), env, ctx);
  await ctx.settle();
  return res;
}

const postJson = (body) => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function seedModel(env, row, schema = {}, defaults = {}) {
  await env.DB.prepare(
    'INSERT INTO models (provider, id, name, category, group_of, cost, cost_currency, dynamic_pricing, endpoint, run_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind(row.provider, row.id, row.name || row.id, row.category || 'Text to Image', row.group_of || 'image',
    row.cost ?? 0.02, 'USD', row.dynamic_pricing ?? 0, row.endpoint || '/api/v1/x', 1).run();
  await env.DB.prepare('INSERT INTO model_params (provider, model_id, schema_json, defaults_json) VALUES (?, ?, ?, ?)')
    .bind(row.provider, row.id, JSON.stringify(schema), JSON.stringify(defaults)).run();
}

/* ── generation ─────────────────────────────────────────────────────── */

test('generate coerces params against the schema before the adapter sends them', async () => {
  const env = openEnv({ MUAPI_API_KEY: 'test-key' });
  await seedModel(env, { provider: 'muapi', id: 'smoke' }, {
    prompt: { type: 'string' }, steps: { type: 'number' }, lora_list: { type: 'array' }, upscale: { type: 'boolean' },
  });
  const seen = [];
  const restore = withFetch(async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ request_id: 'job-1', status: 'processing', cost: { amount_usd: 0.04, amount_credits: 2 } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  try {
    const res = await call(env, '/api/generate', { ...postJson({
      provider: 'muapi', modelId: 'smoke', prompt: 'hello', params: { steps: '7', upscale: 'true', lora_list: 'owner/repo' },
    }) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.requestId, 'job-1');
    assert.equal(body.status, 'processing');
    assert.equal(body.cost, 0.04);
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /api\.muapi\.ai\/api\/v1\/x$/);
    assert.equal(seen[0].body.steps, 7);
    assert.equal(seen[0].body.upscale, true);
    assert.equal(seen[0].body.prompt, 'hello');
    assert.deepEqual(seen[0].body.lora_list, [{ path: 'owner/repo', scale: 1 }]);

    const run = await env.DB.prepare('SELECT status, input_json, cost_usd FROM runs WHERE external_job_id = ?').bind('job-1').first();
    assert.equal(run.status, 'processing');
    assert.equal(JSON.parse(run.input_json).steps, 7);
    assert.equal(run.cost_usd, 0.04);
  } finally { restore(); }
});

test('Replicate submit wraps the coerced body as {version, input}', async () => {
  const env = openEnv({ REPLICATE_API_TOKEN: 'r8_test' });
  await env.DB.prepare(
    'INSERT INTO models (provider, id, name, category, group_of, cost, dynamic_pricing, endpoint, run_count, version_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).bind('replicate', 'owner/model', 'Model', 'Text to Image', 'image', 0.01, 0, '', 0, 'ver-123').run();
  await env.DB.prepare('INSERT INTO model_params (provider, model_id, schema_json, defaults_json) VALUES (?, ?, ?, ?)')
    .bind('replicate', 'owner/model', JSON.stringify({ prompt: { type: 'string' }, num_outputs: { type: 'number' } }), '{}').run();

  const seen = [];
  const restore = withFetch(async (url, init) => {
    seen.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify({ id: 'pred-1', status: 'starting' }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  });
  try {
    const res = await call(env, '/api/generate', {
      ...postJson({ provider: 'replicate', modelId: 'owner/model', prompt: 'a dog', params: { num_outputs: '2' } }),
    });
    assert.equal(res.status, 200);
    assert.match(seen[0].url, /api\.replicate\.com\/v1\/predictions$/);
    assert.equal(seen[0].body.version, 'ver-123');
    assert.equal(seen[0].body.input.prompt, 'a dog');
    assert.equal(seen[0].body.input.num_outputs, 2);
  } finally { restore(); }
});

test('POST /api/generate validates params against stored schema before calling any provider', async () => {
  const env = openEnv({ MUAPI_API_KEY: 'm-key', REPLICATE_API_TOKEN: 'r-key', WAVESPEED_API_KEY: 'w-key' });
  const strictSchema = {
    prompt: { type: 'string', required: true, minLength: 3 },
    model: { type: 'string', options: ['dev', 'schnell'] },
    outputs: { type: 'integer', min: 1, max: 4, options: [1, 2, 4] },
    image_url: { type: 'string', format: 'uri' },
    lora_list: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          path: { type: 'string', required: true },
          scale: { type: 'number', min: 0, max: 4, required: true },
        },
      },
    },
  };
  await seedModel(env, { provider: 'muapi', id: 'strict-m', endpoint: '/api/v1/strict' }, strictSchema);
  await seedModel(env, { provider: 'replicate', id: 'owner/strict-r', endpoint: '' }, strictSchema);
  await seedModel(env, { provider: 'wavespeed', id: 'ws/strict-w', endpoint: '/api/v3/ws/strict-w' }, strictSchema);

  let upstreamCalls = 0;
  const restore = withFetch(async () => {
    upstreamCalls++;
    return Response.json({ request_id: 'ok-1', id: 'ok-1', data: { id: 'ok-1', status: 'processing' }, status: 'processing' });
  });
  try {
    for (const [provider, modelId] of [['muapi', 'strict-m'], ['replicate', 'owner/strict-r'], ['wavespeed', 'ws/strict-w']]) {
      const bad = await call(env, '/api/generate', postJson({
        provider,
        modelId,
        prompt: 'hi',
        params: {
          model: 'invalid-variant',
          outputs: '3',
          image_url: 'not-a-url',
          lora_list: [{ path: 'owner/repo', scale: 9 }],
        },
      }));
      assert.equal(bad.status, 400, `${provider} should return 400`);
      const errBody = await bad.json();
      assert.equal(errBody.error, 'Invalid parameters');
      assert.ok(errBody.message.includes('model:'));
      assert.ok(errBody.errors.prompt);
      assert.ok(errBody.errors.model);
      assert.ok(errBody.errors.outputs);
      assert.ok(errBody.errors.image_url);
      assert.ok(errBody.errors.lora_list);
    }
    assert.equal(upstreamCalls, 0, 'invalid requests must never hit upstream providers');

    // Valid coerced request succeeds and reaches upstream.
    const good = await call(env, '/api/generate', postJson({
      provider: 'muapi',
      modelId: 'strict-m',
      prompt: 'a cinematic cat',
      params: { model: 'schnell', outputs: '4', image_url: 'https://cdn.example.com/cat.png', lora_list: 'owner/repo' },
    }));
    assert.equal(good.status, 200);
    assert.equal(upstreamCalls, 1);
  } finally { restore(); }
});

test('stored provider choices are used for model detail and generation validation without model-specific overrides', async () => {
  const env = openEnv({ REPLICATE_API_TOKEN: 'r8_test' });
  const modelId = 'owner/fixture-model';
  const schema = {
    prompt: { type: 'string', required: true },
    model: { type: 'string', options: ['standard', 'fast'], default: 'standard' },
    num_outputs: { type: 'integer', min: 1, max: 4, default: 1 },
  };
  await seedModel(env, { provider: 'replicate', id: modelId, endpoint: '' }, schema, { model: 'standard', num_outputs: 1 });

  const detailRes = await call(env, `/api/models/replicate/${encodeURIComponent(modelId)}`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.deepEqual(detail.paramSchema.params.model.options, ['standard', 'fast']);
  assert.equal(detail.paramSchema.params.num_outputs.type, 'integer');

  let called = false;
  const restore = withFetch(async () => {
    called = true;
    return Response.json({ id: 'pred-1', status: 'starting' });
  });
  try {
    const bad = await call(env, '/api/generate', postJson({
      provider: 'replicate',
      modelId,
      prompt: 'aznten portrait',
      params: { model: 'invalid', num_outputs: 1.5 },
    }));
    assert.equal(bad.status, 400);
    const body = await bad.json();
    assert.ok(body.errors.model);
    assert.ok(body.errors.num_outputs);
    assert.equal(called, false);
  } finally { restore(); }
});

test('terminal polls archive partial outputs and later recover the missing slot without losing the good copy', async () => {
  const env = openEnv({ MUAPI_API_KEY: 'fixture' });
  await seedModel(env, { provider: 'muapi', id: 'test' });
  const image = 'https://assets.example.com/result.png';
  const video = 'https://assets.example.com/result.mp4';
  let allowImage = false;
  let videoDownloads = 0;
  const restore = withFetch(async (url) => {
    if (url === image) return allowImage ? new Response('image data', { headers: { 'Content-Type': 'image/png' } }) : new Response(null, { status: 503 });
    if (url === video) { videoDownloads++; return new Response('video data', { headers: { 'Content-Type': 'video/mp4' } }); }
    if (url.endsWith('/predictions/job-archive/result')) return Response.json({ status: 'completed', outputs: [image, video] });
    return Response.json({ request_id: 'job-archive' });
  });
  try {
    const submit = await call(env, '/api/generate', postJson({ provider: 'muapi', modelId: 'test', prompt: 'fixture' }));
    assert.equal(submit.status, 200);
    const poll = () => call(env, '/api/predictions/muapi/job-archive');
    const stored = () => env.DB.prepare('SELECT output_urls_json, r2_keys_json FROM runs WHERE external_job_id = ?').bind('job-archive').first();
    assert.equal((await (await poll()).json()).status, 'completed');
    const first = await stored();
    assert.deepEqual(JSON.parse(first.output_urls_json), [image, video]);
    const [gap, videoKey] = JSON.parse(first.r2_keys_json);
    assert.equal(gap, null);
    const read = await call(env, `/api/storage/file?key=${encodeURIComponent(videoKey)}`, { headers: { Range: 'bytes=0-4' } });
    assert.equal(read.status, 206);
    assert.equal(read.headers.get('Content-Type'), 'video/mp4');
    assert.equal(await read.text(), 'video');
    allowImage = true;
    await poll();
    const [imageKey, sameVideoKey] = JSON.parse((await stored()).r2_keys_json);
    assert.match(imageKey, /\.png$/);
    assert.equal(sameVideoKey, videoKey);
    assert.equal(videoDownloads, 1);
  } finally { restore(); }
});

test('scheduled checks archive an unfinished submission without a browser poll and skip it once saved', async () => {
  const env = openEnv({ MUAPI_API_KEY: 'fixture' });
  await seedModel(env, { provider: 'muapi', id: 'test' });
  const output = 'https://assets.example.com/scheduled.png';
  let polls = 0;
  let downloads = 0;
  const restore = withFetch(async (url) => {
    if (url === output) {
      downloads++;
      return new Response('saved by schedule', { headers: { 'Content-Type': 'image/png' } });
    }
    if (url.endsWith('/predictions/job-scheduled/result')) {
      polls++;
      return Response.json({ status: 'completed', outputs: [output] });
    }
    return Response.json({ request_id: 'job-scheduled', status: 'processing' });
  });
  try {
    const submit = await call(env, '/api/generate', postJson({ provider: 'muapi', modelId: 'test', prompt: 'fixture' }));
    assert.equal((await submit.json()).requestId, 'job-scheduled');
    const tick = () => worker.scheduled({ cron: '* * * * *' }, env, createCtx());
    await Promise.all([tick(), tick()]);
    const history = await call(env, '/api/history/runs?provider=muapi&external_job_id=job-scheduled');
    const [run] = (await history.json()).runs;
    assert.equal(run.status, 'completed');
    const [key] = JSON.parse(run.r2_keys_json);
    const read = await call(env, `/api/storage/file?key=${encodeURIComponent(key)}`);
    assert.equal(await read.text(), 'saved by schedule');
    // Simulate the next due window without waiting a minute in the test.
    await env.DB.prepare('UPDATE runs SET next_archive_check_at = NULL WHERE external_job_id = ?').bind('job-scheduled').run();
    await tick();
    assert.equal(polls, 1);
    assert.equal(downloads, 1);
  } finally { restore(); }
});

test('a dead upstream job polls as failed with a readable error, over HTTP 200', async () => {
  const env = openEnv({ REPLICATE_API_TOKEN: 'r8_test', WAVESPEED_API_KEY: 'wsk_test', MUAPI_API_KEY: 'k' });
  const restore = withFetch(async (url) => new Response(JSON.stringify({ detail: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json' } }));
  try {
    for (const provider of ['replicate', 'wavespeed', 'muapi']) {
      const res = await call(env, `/api/predictions/${provider}/missing-job`);
      assert.equal(res.status, 200, `${provider} should settle as a terminal answer`);
      const body = await res.json();
      assert.equal(body.status, 'failed', `${provider} status`);
      assert.ok(body.error, `${provider} error text`);
    }
  } finally { restore(); }
});

test('MuAPI output extraction never returns echoed inputs', () => {
  const fromInputsOnly = extractMuapiOutputs({
    status: 'completed', image_url: 'https://cdn/input.png', video_url: 'https://cdn/in.mp4', prompt: 'cat',
    source_image: 'https://cdn/source.png', mask_url: 'https://cdn/mask.png', output_url: 'https://cdn/result.png',
  });
  assert.deepEqual(fromInputsOnly, ['https://cdn/result.png']);

  const generated = extractMuapiOutputs({
    status: 'completed', image_url: 'https://cdn/input.png', result: { generated_image: 'https://cdn/out.png' },
  });
  assert.ok(!generated.includes('https://cdn/input.png'));
  assert.ok(generated.includes('https://cdn/out.png'));
});

test('server mediaInputParams and the client classifier agree on rejecting non-media names', () => {
  const names = mediaInputParams({
    image_url: { type: 'string', format: 'uri' },
    image_size: { type: 'string' },
    image_strength: { type: 'number' },
    image_count: { type: 'number' },
    prompt: { type: 'string' },
  }).map((p) => p.name);
  assert.deepEqual(names, ['image_url']);
});

test('save refuses private URLs and never rewrites a failed run as a success', async () => {
  const env = openEnv({ MUAPI_API_KEY: 'k' });
  await env.DB.prepare(
    "INSERT INTO runs (provider, model, input_json, external_job_id, status) VALUES ('muapi','m','{}','job-f','failed')"
  ).run();
  const res = await call(env, '/api/outputs/save', {
    ...postJson({ provider: 'muapi', urls: ['https://127.0.0.1/secret.png'], model: 'm', jobId: 'job-f' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.saved.length, 0);
  assert.match(body.errors[0].error, /refusing/);
  const run = await env.DB.prepare("SELECT status FROM runs WHERE external_job_id = 'job-f'").first();
  assert.equal(run.status, 'failed');
});

/* ── storage ────────────────────────────────────────────────────────── */

test('uploads are namespaced under uploads/, typed, and cannot silently overwrite', async () => {
  const env = openEnv();
  const put = (key, type, data = 'hello') => call(env, `/api/storage/upload?key=${encodeURIComponent(key)}`, {
    method: 'POST', headers: { 'Content-Type': type }, body: data,
  });

  const first = await put('evil/thing.png', 'image/png');
  assert.equal(first.status, 200);
  assert.equal((await first.json()).key, 'uploads/evil/thing.png');

  const again = await put('evil/thing.png', 'image/png', 'other');
  assert.equal(again.status, 409);

  const asked = await put('uploaded/thing.png', 'image/png');
  assert.equal(asked.status, 200);
  assert.equal((await asked.json()).key, 'uploads/uploaded/thing.png');

  const svg = await put('x.svg', 'image/svg+xml', '<svg/>');
  assert.equal(svg.status, 415);

  const served = await call(env, '/api/storage/file?key=uploads/evil/thing.png');
  assert.equal(served.status, 200);
  assert.equal(await served.text(), 'hello');
  assert.equal(served.headers.get('Cache-Control'), 'private, max-age=86400');
});

test('an upload over the cap is refused with 413', async () => {
  const env = openEnv();
  // Declared Content-Length over the 100 MB cap, without allocating it.
  const res = await call(env, '/api/storage/upload?key=big.png', {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', 'Content-Length': String(200 * 1024 * 1024) },
    body: 'x',
  });
  assert.equal(res.status, 413);
});

/* ── catalog + history + enhancer ───────────────────────────────────── */

test('catalog listing filters, paginates and reports sync metadata', async () => {
  const env = openEnv();
  await seedModel(env, { provider: 'muapi', id: 'flux-dev', name: 'FLUX Dev' });
  await seedModel(env, { provider: 'wavespeed', id: 'wan-2', name: 'Wan', group_of: 'video' });

  const all = await (await call(env, '/api/models?limit=1')).json();
  assert.equal(all.models.length, 1);
  assert.equal(all.total, 2);
  assert.ok(Array.isArray(all.sync));

  const q = await (await call(env, '/api/models?q=wan')).json();
  assert.deepEqual(q.models.map((m) => m.id), ['wan-2']);

  const byGroup = await (await call(env, '/api/models?group=image')).json();
  assert.deepEqual(byGroup.models.map((m) => m.id), ['flux-dev']);

  const status = await call(env, '/api/catalog/status');
  assert.deepEqual(await status.json(), { providers: [] });
});

test('bad percent-encoding in a route parameter is a 400, not a 500', async () => {
  const env = openEnv();
  for (const path of ['/api/models/muapi/%E0%A4%A', '/api/predictions/muapi/%E0%A4%A', '/api/history/runs/%E0%A4%A']) {
    const res = await call(env, path, path.startsWith('/api/history') ? { method: 'DELETE' } : {});
    assert.equal(res.status, 400, path);
  }
});

test('history extracts the prompt, filters by date range and keeps notes/rating', async () => {
  const env = openEnv();
  await env.DB.prepare(
    "INSERT INTO runs (provider, model, input_json, external_job_id, status, created_at) VALUES ('muapi','m', ?, 'j-old', 'completed', '2026-01-02 10:00:00')"
  ).bind(JSON.stringify({ prompt: 'an old cat', steps: 4 })).run();
  await env.DB.prepare(
    "INSERT INTO runs (provider, model, input_json, external_job_id, status, created_at) VALUES ('muapi','m', ?, 'j-new', 'completed', '2026-06-02 10:00:00')"
  ).bind(JSON.stringify({ input: { prompt: 'a new dog' } })).run();

  const filtered = await (await call(env, '/api/history/runs?since=2026-05-01 00:00:00&until=2026-06-30 23:59:59')).json();
  assert.equal(filtered.total, 1);
  assert.equal(filtered.runs[0].external_job_id, 'j-new');
  assert.equal(filtered.runs[0].prompt, 'a new dog');

  const all = await (await call(env, '/api/history/runs')).json();
  assert.equal(all.runs.find((r) => r.external_job_id === 'j-old').prompt, 'an old cat');

  const id = all.runs.find((r) => r.external_job_id === 'j-new').id;
  assert.equal((await call(env, '/api/history/rate', postJson({ id, rating: 5 }))).status, 200);
  assert.equal((await call(env, `/api/history/runs/${id}`, { ...postJson({ notes: 'great' }), method: 'PATCH' })).status, 200);
  const row = await env.DB.prepare('SELECT rating, notes FROM runs WHERE id = ?').bind(id).first();
  assert.equal(row.rating, 5);
  assert.equal(row.notes, 'great');
});

test('llm-config rejects non-https base URLs, saves redacted keys and tests a provider', async () => {
  const env = openEnv({ OPENROUTER_API_KEY: 'sk-test' });
  const bad = await call(env, '/api/llm-config', {
    ...postJson({ config: { providers: [{ provider: 'openrouter', baseUrl: 'http://insecure.example/v1', model: 'm', apiKey: '' }] } }), method: 'PUT',
  });
  assert.equal(bad.status, 400);

  const good = await call(env, '/api/llm-config', {
    ...postJson({ config: { providers: [{ provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', model: 'vendor/m', apiKey: 'sk-secret' }] } }), method: 'PUT',
  });
  assert.equal(good.status, 200);
  const saved = await good.json();
  assert.equal(saved.config.providers[0].apiKey, '***');

  const restore = withFetch(async (url) => {
    assert.match(url, /openrouter\.ai\/api\/v1\/chat\/completions$/);
    return new Response(JSON.stringify({ model: 'vendor/m', choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  try {
    const tested = await call(env, '/api/llm-config/test', postJson({ index: 0 }));
    assert.equal(tested.status, 200);
    const body = await tested.json();
    assert.equal(body.ok, true);
    assert.equal(body.content, 'ok');
    assert.equal(typeof body.latency_ms, 'number');
  } finally { restore(); }
});

test('storage resolve asks the adapter to ingest before presigning', async () => {
  const env = openEnv({ MUAPI_API_KEY: 'test-key' });
  await env.MEDIA.put('uploads/a.png', new Uint8Array([1, 2, 3]), { httpMetadata: { contentType: 'image/png' } });
  const restore = withFetch(async (url) => {
    assert.match(url, /upload_file/);
    return new Response(JSON.stringify({ url: 'https://cdn.muapi/uploaded.png' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  try {
    const res = await call(env, '/api/storage/resolve', postJson({ key: 'uploads/a.png', provider: 'muapi' }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.via, 'muapi-upload');
    assert.equal(body.url, 'https://cdn.muapi/uploaded.png');
  } finally { restore(); }
});

test('Replicate sync harvests full model records from collections without per-model requests', async () => {
  const env = openEnv({ REPLICATE_API_TOKEN: 'r8_x' });
  const urls = [];
  const model = {
    owner: 'owner', name: 'm1', is_official: true, run_count: 5, url: 'https://replicate.com/owner/m1',
    latest_version: { id: 'v1', openapi_schema: { components: { schemas: { Input: {
      properties: { prompt: { type: 'string' }, steps: { type: 'integer', default: 4 } }, required: ['prompt'],
    } } } } },
  };
  const restore = withFetch(async (url) => {
    urls.push(url);
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.endsWith('/collections')) return json({ results: [{ slug: 'text-to-image' }, { slug: 'image-to-video' }] });
    if (url.endsWith('/collections/text-to-image')) return json({ models: [model] });
    if (url.endsWith('/collections/image-to-video')) return json({ models: [{ ...model, name: 'm2', owner: 'owner' }] });
    return new Response('unexpected ' + url, { status: 500 });
  });
  try {
    const res = await replicate.syncCatalog(env);
    assert.equal(res.ok, true);
    assert.equal(res.entries.length, 2);
    assert.equal(res.entries[0].collections[0], 'text-to-image');
    // only the collection list + one request per collection
    assert.equal(urls.length, 3);
    assert.equal(urls.filter((u) => /\/models\//.test(u)).length, 0);
    const rows = replicate.normalizeCatalog(res);
    assert.equal(rows[0].id, 'owner/m1');
    assert.equal(rows[0].version_id, 'v1');
    assert.equal(rows[0].schema.prompt.required, true);
    assert.equal(rows[0].schema.steps.type, 'integer');
  } finally { restore(); }
});

test('Replicate keeps the previous catalog after a failed collection and prioritizes configured pins on retry', async () => {
  const pin = 'd33pstatetech-stack/aznten_replicate';
  const env = openEnv({ REPLICATE_API_TOKEN: 'fixture', REPLICATE_PINNED_MODELS: pin });
  await seedModel(env, { provider: 'replicate', id: 'previous/model' });
  let fail = true;
  const restore = withFetch(async (url) => {
    if (url.endsWith('/collections')) return Response.json({ results: [{ slug: 'text-to-image' }, { slug: 'image-to-video' }] });
    if (url.endsWith('/collections/text-to-image')) return Response.json({ models: [{ owner: 'official', name: 'popular', is_official: true, run_count: 9000 }] });
    if (url.endsWith('/collections/image-to-video')) return fail ? new Response(null, { status: 503 }) : Response.json({ models: [] });
    if (url.endsWith(`/models/${pin}`)) return Response.json({ owner: 'd33pstatetech-stack', name: 'aznten_replicate', latest_version: { id: 'fixture-version' } });
    throw new Error('Unexpected catalog URL');
  });
  try {
    const sync = () => call(env, '/api/sync', postJson({ provider: 'replicate', maxModels: 1 }));
    assert.equal((await sync()).status, 502);
    assert.equal((await env.DB.prepare('SELECT id FROM models WHERE provider = ?').bind('replicate').first()).id, 'previous/model');
    fail = false;
    assert.equal((await sync()).status, 200);
    const rows = await env.DB.prepare('SELECT id, group_of, version_id FROM models WHERE provider = ?').bind('replicate').all();
    assert.deepEqual(rows.results.map((row) => ({ ...row })), [{ id: pin, group_of: 'image', version_id: 'fixture-version' }]);
  } finally { restore(); }
});

/* ── migrations ─────────────────────────────────────────────────────── */

test('the migration runner applies every numbered file once and reports drift', async () => {
  const files = listMigrations();
  assert.deepEqual(files.map((f) => f.filename), ['0001_init.sql', '0002_cost_and_sync_state.sql', '0003_aznten_library.sql', '0004_scheduled_archival.sql']);
  const plan = planMigrations(files, new Map([[files[0].filename, 'not-the-checksum']]));
  assert.deepEqual(plan.pending.map((f) => f.filename), ['0002_cost_and_sync_state.sql', '0003_aznten_library.sql', '0004_scheduled_archival.sql']);
  assert.deepEqual(plan.drifted.map((f) => f.filename), ['0001_init.sql']);

  const d1 = createEnv().DB;
  const io = {
    async query(sql) {
      if (/^\s*select/i.test(sql)) return d1.prepare(sql).all().then((r) => r.results || []);
      await d1.prepare(sql).run();
      return [];
    },
    async applyFile(f) { d1._db.exec(f.sql); },
  };
  const first = await runMigrations(io);
  assert.deepEqual(first.applied, ['0001_init.sql', '0002_cost_and_sync_state.sql', '0003_aznten_library.sql', '0004_scheduled_archival.sql']);
  const second = await runMigrations(io);
  assert.deepEqual(second.applied, []);
  assert.deepEqual(second.skipped, ['0001_init.sql', '0002_cost_and_sync_state.sql', '0003_aznten_library.sql', '0004_scheduled_archival.sql']);
});

/* -- storage streaming, enhancer keys, guards ------------------------- */

test('a streamed upload larger than one R2 part lands byte-for-byte without buffering', async () => {
  const env = openEnv();
  const size = 9 * 1024 * 1024;
  const all = new Uint8Array(size);
  for (let i = 0; i < size; i++) all[i] = i % 251;
  let bytes = all;
  let closed = false;
  const body = new ReadableStream({
    pull(controller) {
      if (closed) { controller.close(); return; }
      if (!bytes.length) { closed = true; controller.close(); return; }
      controller.enqueue(bytes.subarray(0, 4 * 1024 * 1024)); bytes = bytes.subarray(4 * 1024 * 1024);
    },
  });
  const res = await call(env, '/api/storage/upload?key=clip.mp4', {
    method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body, duplex: 'half',
  });
  assert.equal(res.status, 200);
  const saved = await res.json();
  assert.equal(saved.key, 'uploads/clip.mp4');
  assert.equal(saved.size, size);
  const object = await env.MEDIA.get('uploads/clip.mp4');
  const read = new Uint8Array(await object.arrayBuffer());
  assert.equal(read.length, size);
  for (let i = 0; i < size; i += 9973) assert.equal(read[i], i % 251);
});

test('putStream stops an oversized stream, reports 413 and leaves no object', async () => {
  const env = openEnv();
  const chunk = new Uint8Array(512).fill(7);
  let sent = 0;
  const source = new ReadableStream({
    pull(controller) { if (sent++ < 20) controller.enqueue(chunk); else controller.close(); },
  });
  await assert.rejects(
    () => putStream(env.MEDIA, 'uploads/too-big.png', source, 0, 2048, { httpMetadata: { contentType: 'image/png' } }),
    (err) => err.status === 413 && /file too large/.test(err.message),
  );
  assert.equal(await env.MEDIA.head('uploads/too-big.png'), null);
});

test('an object over the ingest cap is exposed by presigned URL, never by provider upload', async () => {
  const env = openEnv({
    MUAPI_API_KEY: 'test-key', R2_ACCOUNT_ID: 'acct', R2_ACCESS_KEY_ID: 'ak', R2_SECRET_ACCESS_KEY: 'sk',
  });
  await env.MEDIA.put('uploads/big.mp4', new Uint8Array(26 * 1024 * 1024), { httpMetadata: { contentType: 'video/mp4' } });
  const restore = withFetch(async (url) => { throw new Error('the provider must not be called: ' + url); });
  try {
    const res = await call(env, '/api/storage/resolve', postJson({ key: 'uploads/big.mp4', provider: 'muapi' }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.via, 'presigned-url');
    assert.match(body.url, /^https:\/\/acct\.r2\.cloudflarestorage\.com\/subq-studio-assets\/uploads\/big\.mp4\?/);
  } finally { restore(); }
});

test('readJson caps bytes, so a short multi-byte body cannot exceed the limit', async () => {
  const request = (text) => req('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: text });
  // 16 characters that are 32 bytes as UTF-8: under a naive length check, over the byte cap.
  await assert.rejects(() => readJson(request('\u{1F600}'.repeat(16)), 20), (err) => err.status === 413);
  assert.deepEqual(await readJson(request('{"a":1}'), 20), { a: 1 });
});

test('the enhancer chain keeps each stored key with its own row after a reorder or a delete', async () => {
  const env = openEnv();
  const save = (providers) => call(env, '/api/llm-config', { ...postJson({ config: { providers } }), method: 'PUT' });
  const first = await save([
    { provider: 'a', baseUrl: 'https://a.example/v1', model: 'a-model', apiKey: 'key-a' },
    { provider: 'b', baseUrl: 'https://b.example/v1', model: 'b-model', apiKey: 'key-b' },
    { provider: 'c', baseUrl: 'https://c.example/v1', model: 'c-model', apiKey: 'key-c' },
  ]);
  assert.equal(first.status, 200);

  // Reordered by a client that reports where each row came from.
  const reordered = await save([
    { provider: 'c', baseUrl: 'https://c.example/v1', model: 'c-model', apiKey: '***', apiKeyFrom: 2 },
    { provider: 'a', baseUrl: 'https://a.example/v1', model: 'a-model', apiKey: '***', apiKeyFrom: 0 },
    { provider: 'b', baseUrl: 'https://b.example/v1', model: 'b-model', apiKey: '***', apiKeyFrom: 1 },
  ]);
  assert.equal(reordered.status, 200);
  let stored = JSON.parse((await env.DB.prepare('SELECT json FROM llm_config WHERE id=1').first()).json);
  assert.deepEqual(stored.providers.map((p) => p.apiKey), ['key-c', 'key-a', 'key-b']);

  // An older client sends no reference at all: the identical base URL + model still wins.
  await save([
    { provider: 'b', baseUrl: 'https://b.example/v1', model: 'b-model', apiKey: '***' },
    { provider: 'c', baseUrl: 'https://c.example/v1', model: 'c-model', apiKey: '***' },
  ]);
  stored = JSON.parse((await env.DB.prepare('SELECT json FROM llm_config WHERE id=1').first()).json);
  assert.deepEqual(stored.providers.map((p) => [p.model, p.apiKey]), [['b-model', 'key-b'], ['c-model', 'key-c']]);
});

test('missing rows answer 404 instead of a silent success', async () => {
  const env = openEnv();
  assert.equal((await call(env, '/api/history/runs/9999', { ...postJson({ notes: 'x' }), method: 'PATCH' })).status, 404);
  assert.equal((await call(env, '/api/loras/custom/9999', { method: 'DELETE' })).status, 404);
});