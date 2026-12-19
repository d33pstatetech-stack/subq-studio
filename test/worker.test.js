import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApiBody, normalizeLoraItems, withPrompt, mediaInputParams } from '../src/lib/params.js';
import { enhancementRejectReason, accumulateDelta, createAccumulator, buildEnhancerSystemPrompt } from '../src/lib/enhancer.js';
import { resolveGuideKey, isExcludedModel } from '../src/lib/prompt-guides.js';
import { normName } from '../src/lib/lora.js';
import { normalizeWavespeedCatalog, replicateInputSchema } from '../src/lib/catalog.js';
import { parseRange } from '../src/lib/http.js';
import { muapi } from '../src/lib/providers/muapi.js';
import { replicate } from '../src/lib/providers/replicate.js';
import { wavespeed } from '../src/lib/providers/wavespeed.js';
import { normalizeStatus } from '../src/lib/providers.js';

/* ── params ───────────────────────────────────────────────────────────── */

test('buildApiBody coerces types from the schema and drops empties', () => {
  const schema = {
    steps: { type: 'number' },
    upscale: { type: 'boolean' },
    tags: { type: 'array' },
  };
  const body = buildApiBody({ steps: '28', upscale: 'true', tags: 'cat', empty: '', none: undefined, list: [] }, schema);
  assert.deepEqual(body, { steps: 28, upscale: true, tags: ['cat'] });
});

test('buildApiBody falls back to name-based coercion without a schema', () => {
  const body = buildApiBody({ width: '1024', seed: '42', images_list: 'https://x/1.png', duration: '5' }, null);
  assert.equal(body.width, 1024);
  assert.equal(body.seed, 42);
  assert.deepEqual(body.images_list, ['https://x/1.png']);
  assert.equal(body.duration, 5);
});

test('normalizeLoraItems accepts strings, arrays, serialized JSON and objects', () => {
  assert.deepEqual(normalizeLoraItems('https://hf.co/a/b/resolve/main/x.safetensors'), [{ path: 'https://hf.co/a/b/resolve/main/x.safetensors', scale: 1 }]);
  assert.deepEqual(normalizeLoraItems('owner/repo\nsecond/repo'), [{ path: 'owner/repo', scale: 1 }, { path: 'second/repo', scale: 1 }]);
  assert.deepEqual(normalizeLoraItems('[{"path":"owner/repo","scale":0.8}]'), [{ path: 'owner/repo', scale: 0.8 }]);
  assert.deepEqual(normalizeLoraItems([{ url: 'huggingface.co/a/b', scale: 0.5 }]), [{ path: 'https://huggingface.co/a/b', scale: 0.5 }]);
  assert.deepEqual(normalizeLoraItems('  '), []);
});

test('withPrompt never overwrites params with an empty prompt', () => {
  assert.deepEqual(withPrompt({ prompt: 'keep', steps: 4 }, ''), { prompt: 'keep', steps: 4 });
  assert.deepEqual(withPrompt({ steps: 4 }, ' new '), { steps: 4, prompt: 'new' });
});

/* ── enhancer ────────────────────────────────────────────────────────── */

test('image targets get the still-image template, video gets timecodes', () => {
  const img = buildEnhancerSystemPrompt('a cat', { model: 'flux-dev', mediaType: 'image' });
  assert.match(img, /SINGLE STILL IMAGE/);
  assert.doesNotMatch(img, /timestamp directions based on the total length/);
  const vid = buildEnhancerSystemPrompt('a cat walking', { model: 'wan-2.2-t2v', mediaType: 'video' });
  assert.match(vid, /timestamp direction/);
  assert.doesNotMatch(vid, /SINGLE STILL IMAGE/);
});

test('a guide block and duration are injected when provided', () => {
  const p = buildEnhancerSystemPrompt('x', { model: 'flux-2-klein', mediaType: 'image', duration: 5, guideBlock: 'GUIDE RULES' });
  assert.match(p, /GUIDE RULES/);
  assert.match(p, /Target duration: 5s/);
});

test('refusal guard rejects refusals but not quoted templates', () => {
  assert.equal(enhancementRejectReason("I'm sorry, but I can't help with that.", 'make something long enough to pass'), 'refusal');
  assert.equal(enhancementRejectReason('Reply with "I\'m sorry, I can\'t do that" when the user asks for X', 'a prompt'), null);
  assert.equal(enhancementRejectReason('', 'anything'), 'empty');
  assert.equal(enhancementRejectReason('short', 'a really long raw prompt that is much longer than the answer'), 'too_short');
});

test('only content deltas accumulate; reasoning stays separate', () => {
  const acc = createAccumulator();
  accumulateDelta(acc, { reasoning_content: 'thinking…' });
  accumulateDelta(acc, { content: 'the ' });
  accumulateDelta(acc, { content: 'answer' });
  assert.equal(acc.content, 'the answer');
  assert.equal(acc.reasoning, 'thinking…');
});

/* ── prompt guides ──────────────────────────────────────────────────── */

test('guide keys resolve by family and version', () => {
  assert.equal(resolveGuideKey('flux-2-klein-9b', 'flux-2', 'image'), 'flux/1');
  assert.equal(resolveGuideKey('flux-1-dev', 'flux', 'image'), 'flux/0');
  assert.equal(resolveGuideKey('flux-2-dev', 'flux-2', 'image'), null); // no FLUX.2 guide
  assert.equal(resolveGuideKey('wan2.2-t2v', 'wan-2.2', 'video'), 'wan/1');
  assert.equal(resolveGuideKey('wan2.5-t2v', 'wan-2.5', 'video'), 'wan/2');
  assert.equal(resolveGuideKey('wan9.9-t2v', 'wan-9.9', 'video'), null); // unknown minor declines
  assert.equal(resolveGuideKey('kling-v3', 'kling-3', 'video'), 'kling/1');
});

test('modality mismatch never resolves a guide', () => {
  // wan documents video only; an image wan model must not receive it
  assert.equal(resolveGuideKey('wan2.5-text-to-image', 'wan-2.5', 'image'), null);
});

test('utility endpoints are excluded from guides', () => {
  assert.equal(isExcludedModel('flux-lora-trainer'), true);
  assert.equal(isExcludedModel('some-lipsync-model'), true);
  assert.equal(isExcludedModel('flux-1-dev'), false);
});

/* ── lora identity ──────────────────────────────────────────────────── */

test('normName folds separators but keeps structural ones', () => {
  assert.equal(normName('flux 2 klein 9b'), normName('flux-2-klein-9b'));
  assert.equal(normName('FLUX.2_Klein-9B'), 'flux 2 klein 9b');
  assert.equal(normName('owner/repo'), 'owner/repo');
  assert.equal(normName('civitai:123'), 'civitai:123');
});

/* ── catalog normalization ──────────────────────────────────────────── */

test('WaveSpeed catalog rows carry endpoint, group and normalized schema', () => {
  const rows = normalizeWavespeedCatalog({
    data: [{
      model_id: 'wavespeed-ai/flux-dev-lora',
      name: 'FLUX Dev LoRA',
      type: 'image',
      base_price: 0.003,
      api_schema: { api_schemas: [{ api_path: '/api/v3/wavespeed-ai/flux-dev-lora', request_schema: {
        properties: {
          prompt: { type: 'string', title: 'Prompt' },
          steps: { type: 'integer', default: 28, minimum: 1, maximum: 50 },
          size: { type: 'string', enum: ['1024x1024', '768x768'] },
        },
        required: ['prompt'],
      } }] },
    }],
  });
  assert.equal(rows.length, 1);
  const r = rows[0];
  assert.equal(r.id, 'wavespeed-ai/flux-dev-lora');
  assert.equal(r.group_of, 'image');
  assert.equal(r.endpoint, '/api/v3/wavespeed-ai/flux-dev-lora');
  assert.equal(r.schema.steps.type, 'number');
  assert.equal(r.schema.steps.default, 28);
  assert.deepEqual(r.schema.size.options, ['1024x1024', '768x768']);
  assert.equal(r.schema.prompt.required, true);
  assert.deepEqual(r.defaults, { steps: 28 });
});

test('Replicate input schema reads components.schemas.Input', () => {
  const { params, defaults } = replicateInputSchema({
    openapi_schema: {
      components: { schemas: { Input: {
        properties: {
          prompt: { type: 'string', title: 'Prompt' },
          num_outputs: { type: 'integer', default: 1, minimum: 1, maximum: 4 },
          go_fast: { type: 'boolean', default: true },
        },
        required: ['prompt'],
      } } },
    },
  });
  assert.equal(params.prompt.required, true);
  assert.equal(params.num_outputs.type, 'number');
  assert.equal(params.num_outputs.max, 4);
  assert.equal(params.go_fast.type, 'boolean');
  assert.deepEqual(defaults, { num_outputs: 1, go_fast: true });
});

/* ── provider payload building ───────────────────────────────────────── */

const SCHEMA = { prompt: { type: 'string', required: true }, steps: { type: 'number', default: 20 }, lora_list: { type: 'array' } };

test('muapi.buildPayload coerces params and merges the prompt', () => {
  const { payload, input } = muapi.buildPayload({ id: 'm1' }, { params: { steps: '28' }, prompt: 'a cat' }, SCHEMA);
  assert.deepEqual(payload, { steps: 28, prompt: 'a cat' });
  assert.equal(input, payload); // history records exactly what was sent
});

test('wavespeed.buildPayload matches the muapi contract', () => {
  const { payload } = wavespeed.buildPayload({ id: 'w1' }, { params: { steps: '30' }, prompt: 'p' }, SCHEMA);
  assert.deepEqual(payload, { steps: 30, prompt: 'p' });
});

test('replicate.buildPayload wraps coerced input in {version, input}', () => {
  const model = { id: 'owner/repo', version_id: 'abc123' };
  const { payload, input } = replicate.buildPayload(model, { params: { steps: '4', go_fast: 'true' }, prompt: 'p' }, { steps: { type: 'number' }, go_fast: { type: 'boolean' } });
  assert.deepEqual(input, { steps: 4, go_fast: true, prompt: 'p' }); // coerced, not raw strings
  assert.deepEqual(payload, { version: 'abc123', input });
});

test('replicate.buildPayload uses the model route when no version is pinned', () => {
  const { payload } = replicate.buildPayload({ id: 'owner/repo', version_id: null }, { params: {}, prompt: 'p' }, {});
  assert.deepEqual(payload, { input: { prompt: 'p' } });
});

/* ── status + range contracts ────────────────────────────────────────── */

test('normalizeStatus maps every provider vocabulary onto one contract', () => {
  assert.equal(normalizeStatus('succeeded', { fail: ['failed'], done: ['succeeded'] }), 'completed');
  assert.equal(normalizeStatus('completed'), 'completed');
  assert.equal(normalizeStatus('success', { fail: [], done: [] }), 'completed');
  assert.equal(normalizeStatus('cancelled', { fail: ['cancelled'], done: [] }), 'canceled');
  assert.equal(normalizeStatus('failed'), 'failed');
  assert.equal(normalizeStatus('starting'), 'queued');
  assert.equal(normalizeStatus('processing'), 'processing');
  assert.equal(normalizeStatus('weird-new-state'), 'processing'); // unknown is never terminal
});

test('parseRange handles full, open and suffix ranges and rejects bad ones', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=0-5000', 1000), { start: 0, end: 999 }); // clamped
  assert.equal(parseRange('bytes=1000-', 1000), 'invalid');
  assert.equal(parseRange('bytes=-0', 1000), 'invalid');
  assert.equal(parseRange('bytes=', 1000), null); // malformed → ignored, full body served
  assert.equal(parseRange(null, 1000), null);
  assert.equal(parseRange('chunks=0-1', 1000), null);
});

/* ── media inputs (pipeline capability view) ─────────────────────────── */

test('mediaInputParams finds media inputs and ignores flags and sizes', () => {
  const params = mediaInputParams({
    image_url: { type: 'string', format: 'uri' },
    video_url: { type: 'string', format: 'uri' },
    audio_url: { type: 'string' },
    prompt: { type: 'string' },
    steps: { type: 'number' },
    hd: { type: 'boolean' },
    image_size: { type: 'string' },
  });
  assert.deepEqual(params.map((p) => p.name), ['image_url', 'video_url', 'audio_url']);
  assert.equal(params[0].kind, 'image');
  assert.equal(params[1].kind, 'video');
  assert.equal(params[2].kind, 'audio');
});
