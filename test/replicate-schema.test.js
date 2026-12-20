import test from 'node:test';
import assert from 'node:assert/strict';
import { replicate } from '../src/lib/providers/replicate.js';

const env = { REPLICATE_API_TOKEN: 'fixture' };
const model = (name, latest_version, extra = {}) => ({ owner: 'owner', name, latest_version, ...extra });
const schema = (id) => ({ id, openapi_schema: { components: { schemas: { Input: {
  type: 'object', properties: { steps: { type: 'integer', minimum: 1, default: 6 }, quality: { type: 'string', enum: ['low', 'high'] } },
} } } } });

function mockFetch(t, respond) {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, search } = new URL(url);
    const path = pathname + search;
    calls.push(path);
    return respond(path, init);
  });
  return calls;
}

test('Replicate sync keeps collection membership but uses the duplicate with the input schema', async (t) => {
  const calls = mockFetch(t, (path) => {
    if (path === '/v1/collections') return Response.json({ results: [{ slug: 'first' }, { slug: 'second' }] });
    if (path === '/v1/collections/first') return Response.json({ models: [model('shared', { id: 'v1' })] });
    if (path === '/v1/collections/second') return Response.json({ models: [model('shared', schema('v1'))] });
    throw new Error(`Unexpected GET ${path}`);
  });
  const result = await replicate.syncCatalog(env, { concurrency: 1 });
  assert.equal(result.ok, true);
  assert.deepEqual(result.entries[0].collections, ['first', 'second']);
  const [row] = replicate.normalizeCatalog(result);
  assert.deepEqual(row.schema.quality.options, ['low', 'high']);
  assert.equal(row.defaults.steps, 6);
  assert.equal(calls.length, 3);
});

test('Replicate sync only hydrates selected rows missing their embedded inputs', async (t) => {
  const calls = mockFetch(t, (path) => {
    if (path === '/v1/collections') return Response.json({ results: [{ slug: 'first' }] });
    if (path === '/v1/collections/first') return Response.json({ models: [
      model('missing', { id: 'older-version' }, { run_count: 10 }),
      model('ready', schema('v1'), { run_count: 5 }),
      model('capped-out', null),
    ] });
    if (path === '/v1/models/owner/missing') return Response.json(model('missing', schema('new-version'), { run_count: 11 }));
    throw new Error(`Unexpected GET ${path}`);
  });
  const result = await replicate.syncCatalog(env, { maxModels: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.deepEqual(calls, ['/v1/collections', '/v1/collections/first', '/v1/models/owner/missing']);
  const [hydrated] = replicate.normalizeCatalog(result);
  assert.equal(hydrated.version_id, 'new-version');
  assert.equal(hydrated.schema.steps.min, 1);
  assert.equal(result.schemaMissing, 0);
});

test('Replicate retains real schema inputs for official models with a null version ID', async (t) => {
  const calls = mockFetch(t, (path, init) => {
    if (path === '/v1/collections') return Response.json({ results: [{ slug: 'official' }] });
    if (path === '/v1/collections/official') return Response.json({ models: [model('current', schema(null), { is_official: true })] });
    assert.equal(path, '/v1/models/owner/current/predictions');
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { input: { steps: 8, quality: 'high' } });
    return Response.json({ id: 'mock-prediction' });
  });
  const result = await replicate.syncCatalog(env);
  const [row] = replicate.normalizeCatalog(result);
  assert.equal(row.version_id, null);
  assert.equal(row.is_official, 1);
  assert.equal(row.defaults.steps, 6);
  assert.equal(result.schemaMissing, 0);
  const { payload } = replicate.buildPayload(row, { params: { steps: '8', quality: 'high' } }, row.schema);
  assert.equal((await replicate.submit(env, row, payload)).jobId, 'mock-prediction');
  assert.equal(calls.length, 3);
});

test('Replicate refuses to replace a catalog when collection discovery is incomplete', async (t) => {
  let next = '?cursor=more';
  const calls = mockFetch(t, () => Response.json({ results: [{ slug: 'official' }], next }));
  assert.match((await replicate.syncCatalog(env, { maxPages: 1 })).error, /page limit/);
  assert.deepEqual(calls, ['/v1/collections']);
  assert.match((await replicate.syncCatalog(env)).error, /repeated.*cursor/);
  assert.deepEqual(calls.splice(0), ['/v1/collections', '/v1/collections', '/v1/collections?cursor=more']);
  next = 'https://elsewhere.example/v1/collections?cursor=more';
  assert.match((await replicate.syncCatalog(env)).error, /invalid collection cursor/);
  assert.deepEqual(calls, ['/v1/collections']);
});

test('Replicate caps concurrent requests and has a shared collection, pin and hydration budget', async (t) => {
  let active = 0;
  let peak = 0;
  const calls = mockFetch(t, async (path) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((done) => setImmediate(done));
    active--;
    if (path === '/v1/collections') return Response.json({ results: Array.from({ length: 39 }, (_, i) => ({ slug: `curated-${i}` })) });
    const collection = path.match(/^\/v1\/collections\/curated-(\d+)$/);
    if (collection) return Response.json({ models: [model(`m${collection[1]}`, null)] });
    if (path === '/v1/models/owner/pin') return Response.json(model('pin', schema('current')));
    return new Response(null, { status: 404 });
  });
  const result = await replicate.syncCatalog({ ...env, REPLICATE_PINNED_MODELS: 'owner/pin' }, { concurrency: 100 });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 46);
  assert.equal(peak, 6);
  assert.equal(result.entries[0].name, 'owner/pin');
  assert.equal(result.unavailable, 5);
  assert.equal(result.schemaMissing, 34);
});

test('Replicate no longer truncates the current size of its curated catalog by default', async (t) => {
  mockFetch(t, (path) => {
    if (path === '/v1/collections') return Response.json({ results: [{ slug: 'curated' }] });
    if (path === '/v1/collections/curated') return Response.json({ models: Array.from({ length: 1037 }, (_, i) => model(`m${i}`, schema('v1'))) });
    throw new Error(`Unexpected GET ${path}`);
  });
  const result = await replicate.syncCatalog(env);
  assert.equal(result.ok, true);
  assert.equal(result.entries.length, 1037);
  assert.equal(result.truncated, false);
});
