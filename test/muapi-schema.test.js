import { test } from 'node:test';
import assert from 'node:assert/strict';
import { muapi } from '../src/lib/providers/muapi.js';
import { withFetch } from './helpers/bindings.js';

const base = 'https://muapi-proxy.example/api/v1';
const specUrl = 'https://api.muapi.ai/openapi.json';
const endpoint = (name) => `/api/v1/${name}`;
const model = (name, input_fields, rest = {}) => ({ name, endpoint: endpoint(name), input_fields, ...rest });
const post = (schema) => ({ post: { requestBody: { content: { 'application/json': { schema } } } } });
const detail = (model, input) => ({
  name: model.name, endpoint: model.endpoint,
  input_schema: { schemas: { input_data: input, output_data: { properties: { video: { type: 'string' } } } } },
});

function stubCatalog(t, models, paths, getDetail) {
  const requests = [];
  t.after(withFetch((url, init) => {
    assert.ok(!init?.method || init.method === 'GET');
    if (url === specUrl) {
      assert.equal(init?.headers, undefined);
      return Response.json({ paths });
    }
    assert.equal(init.headers['x-api-key'], 'fixture-key');
    assert.equal(init.redirect, 'manual');
    if (url === `${base}/models`) return Response.json({ models });
    assert.ok(url.startsWith(`${base}/models/`));
    const name = url.slice(`${base}/models/`.length);
    requests.push(name);
    return getDetail(name);
  }));
  return requests;
}

const env = { MUAPI_BASE_URL: base, MUAPI_API_KEY: 'fixture-key' };

test('MuAPI fetches exact-model metadata only for catalog and OpenAPI gaps', async (t) => {
  const complete = model('already-complete', ['prompt', 'webhook_url']);
  const partial = model('partial-video', ['prompt', 'quality', 'camera_fixed']);
  const absent = model('legacy-editor', ['images_list', 'style', 'iterations', 'strength', 'weights']);
  const disabled = model('disabled-edit', ['prompt'], { is_enabled: false });
  const nonMedia = model('environment-tool', ['profile'], { domain: 'sandbox' });
  const requests = stubCatalog(t, [complete, partial, absent, disabled, nonMedia], {
    [complete.endpoint]: post({ properties: { prompt: { type: 'string' } } }),
    [partial.endpoint]: post({ properties: {
      prompt: { type: 'string' }, quality: { type: 'string', enum: ['low', 'high'], default: 'high' },
    } }),
  }, (name) => {
    if (name === partial.name) {
      return Response.json(detail(partial, { properties: {
        quality: { type: 'string', enum: ['disagree'], default: 'disagree' },
        camera_fixed: { type: 'boolean', default: false },
      } }));
    }
    if (name === absent.name) {
      return Response.json(detail(absent, {
        'x-order-properties': ['style', 'images_list'],
        required: ['images_list'],
        properties: {
          images_list: { type: 'array', items: { type: 'string' }, maxItems: 4 },
          style: { type: 'string', enum: ['natural', 'graphic'], default: 'natural' },
          iterations: { type: 'int', minValue: 0, maxValue: 15, step: 1 },
          strength: { type: 'int', minValue: 0, maxValue: 2, step: 0.1 },
          weights: { type: 'array', items: { type: 'object', properties: { scale: { type: 'number', minValue: 0, maxValue: 4 } } } },
          webhook_url: { type: 'string' },
        },
      }));
    }
    throw new Error(`Unexpected detail request for ${name}`);
  });

  const res = await muapi.syncCatalog(env);
  assert.equal(res.ok, true);
  assert.equal(res.missing, 0);
  assert.deepEqual(requests.sort(), [absent.name, partial.name].sort());
  const [, partialRow, absentRow] = muapi.normalizeCatalog(res);
  assert.deepEqual(partialRow.schema.quality.options, ['low', 'high']);
  assert.deepEqual(partialRow.defaults, { quality: 'high', camera_fixed: false });
  assert.equal(absentRow.endpoint, absent.endpoint);
  assert.deepEqual(Object.keys(absentRow.schema), ['style', 'images_list', 'iterations', 'strength', 'weights']);
  assert.deepEqual(absentRow.schema.style.options, ['natural', 'graphic']);
  assert.deepEqual(absentRow.schema.images_list, { type: 'array', required: true, items: { type: 'string' }, maxItems: 4 });
  assert.deepEqual(absentRow.schema.iterations, { type: 'integer', min: 0, max: 15, step: 1 });
  assert.deepEqual(absentRow.schema.strength, { type: 'number', min: 0, max: 2, step: 0.1 });
  assert.deepEqual(absentRow.schema.weights.items.properties.scale, { type: 'number', min: 0, max: 4 });
});

test('MuAPI leaves inputs unknown rather than inventing a schema on missing or mismatched metadata', async (t) => {
  const absent = model('not-in-docs', ['model']);
  const mismatch = model('alias', ['images_list']);
  stubCatalog(t, [absent, mismatch], {}, (name) => name === absent.name
    ? new Response(null, { status: 404 })
    : Response.json(detail({ ...mismatch, endpoint: '/api/v1/different-model' }, { properties: { images_list: { type: 'string' } } })));

  const res = await muapi.syncCatalog(env);
  assert.equal(res.ok, true);
  assert.equal(res.missing, 2);
  assert.deepEqual(muapi.normalizeCatalog(res).map((row) => row.schema), [{}, {}]);
});

test('MuAPI refuses a partial refresh when model detail service is rate limited', async (t) => {
  stubCatalog(t, [model('not-in-docs', ['prompt'])], {}, () => new Response(null, { status: 429 }));
  const res = await muapi.syncCatalog(env);
  assert.equal(res.ok, false);
  assert.match(res.error, /existing catalog was kept/);
});
