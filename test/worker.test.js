import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApiBody, normalizeLoraItems, withPrompt } from '../src/lib/params.js';
import { enhancementRejectReason, accumulateDelta, createAccumulator, buildEnhancerSystemPrompt } from '../src/lib/enhancer.js';
import { resolveGuideKey, isExcludedModel } from '../src/lib/prompt-guides.js';
import { normName } from '../src/lib/lora.js';
import { normalizeMuapiCatalog, normalizeReplicateModel, normalizeWavespeedCatalog, replicateInputSchema } from '../src/lib/catalog.js';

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

test('WaveSpeed uses upstream task slugs and classifies by output modality', () => {
  const types = ['text-to-image', 'image-to-video', 'image-to-3d', 'video-to-audio', 'image-to-text', 'upscale-video', 'digital-human', 'training'];
  const rows = normalizeWavespeedCatalog({ data: types.map((type) => ({ type, model_id: `owner/${type}` })) });
  assert.deepEqual(rows.map((r) => r.group_of), ['image', 'video', '3d', 'audio', 'text', 'video', 'video', 'other']);
  assert.equal(rows[1].category, 'Image to Video');
});

test('MuAPI canonicalizes avatar and LoRA categories and respects the listed endpoint', () => {
  const endpoint = '/api/v1/test/image-to-video';
  const rows = normalizeMuapiCatalog({ models: [
    { name: 'avatar', endpoint, group_of: 'avatar', category: 'Image to Video' },
    { name: 'demo-text-to-image-lora', group_of: 'ai-tools', category: 'Lora Support' },
    { name: 'unreleased', is_coming_soon: true },
  ] }, { paths: { [endpoint]: { post: { tags: ['Other'] } } } });
  assert.deepEqual(rows.map((r) => r.group_of), ['video', 'image']);
  assert.equal(rows[0].endpoint, endpoint);
  assert.equal(rows[1].category, 'Text to Image');
});

test('Replicate modality is stable when a LoRA model appears in different collections', () => {
  const model = { owner: 'owner', name: 'wan-demo-image-to-video-lora' };
  for (const collections of [['text-to-image', 'image-to-video'], ['image-to-video', 'text-to-image']]) {
    const row = normalizeReplicateModel(model, collections);
    assert.equal(row.group_of, 'video');
    assert.equal(row.category, 'Image to Video');
  }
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
