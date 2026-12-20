import test from 'node:test';
import assert from 'node:assert/strict';
import { wavespeed } from '../src/lib/providers/wavespeed.js';

const env = { WAVESPEED_API_KEY: 'test-only', WAVESPEED_BASE_URL: 'https://wavespeed.example/api/v3' };

test('WaveSpeed reads controls from the bulk model-run schema in one GET and reports schema gaps', async (t) => {
  const id = 'wavespeed-ai/z-image/turbo';
  const fetchMock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, `${env.WAVESPEED_BASE_URL}/models`);
    assert.equal(init.method ?? 'GET', 'GET');
    assert.equal(init.headers.Authorization, 'Bearer test-only');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(init.redirect, 'manual');
    return Response.json({ code: 200, data: [
      { model_id: id, type: 'text-to-image', api_schema: { api_schemas: [
        { type: 'model_result', method: 'GET', api_path: '/api/v3/predictions/{request_id}/result', request_schema: {
          properties: { request_id: { type: 'string' } },
        } },
        { type: 'model_run', method: 'POST', api_path: `/api/v3/${id}`, request_schema: {
          type: 'object', additionalProperties: false, required: ['prompt'],
          'x-order-properties': ['prompt', 'strength', 'output_format'],
          properties: {
            output_format: { type: 'string', enum: ['jpeg', 'png', 'webp'], default: 'jpeg' },
            prompt: { type: 'string' },
            strength: { type: 'number', minimum: 0, maximum: 1, default: 0.6 },
          },
        } },
      ] } },
      { model_id: 'provider/without-schema', type: 'text-to-image' },
    ] });
  });
  const result = await wavespeed.syncCatalog(env);
  assert.equal(result.ok, true);
  assert.equal(result.scanned, 2);
  assert.equal(result.missing, 1);
  assert.equal(fetchMock.mock.callCount(), 1);
  const [model, withoutSchema] = wavespeed.normalizeCatalog(result);
  assert.equal(model.endpoint, `/api/v3/${id}`);
  assert.deepEqual(Object.keys(model.schema), ['prompt', 'strength', 'output_format']);
  assert.equal(model.schema.prompt.required, true);
  assert.deepEqual(model.schema.output_format.options, ['jpeg', 'png', 'webp']);
  assert.equal(model.schema.strength.max, 1);
  assert.deepEqual(model.defaults, { strength: 0.6, output_format: 'jpeg' });
  assert.deepEqual(withoutSchema.schema, {});
});

test('WaveSpeed rejects failed HTTP responses, provider error envelopes and malformed bulk bodies', async (t) => {
  const upstream = [
    new Response('Unauthorized', { status: 401 }),
    new Response(null, { status: 302, headers: { Location: 'https://example.net/models' } }),
    Response.json({ code: 500, data: [] }),
    Response.json({ code: 200, data: {} }),
    new Response('not JSON'),
  ];
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => upstream.shift());
  assert.deepEqual(await wavespeed.syncCatalog(env), { ok: false, error: 'Failed to fetch catalog (401)' });
  assert.deepEqual(await wavespeed.syncCatalog(env), { ok: false, error: 'Failed to fetch catalog (302)' });
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await wavespeed.syncCatalog(env), { ok: false, error: 'Invalid WaveSpeed catalog response' });
  }
  assert.equal(fetchMock.mock.callCount(), 5);
});
