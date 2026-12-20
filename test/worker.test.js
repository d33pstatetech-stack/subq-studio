import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildApiBody, normalizeLoraItems, withPrompt, mediaInputParams, validateParams } from '../src/lib/params.js';
import { enhancementRejectReason, accumulateDelta, createAccumulator, buildEnhancerSystemPrompt } from '../src/lib/enhancer.js';
import { resolveGuideKey, isExcludedModel } from '../src/lib/prompt-guides.js';
import { normName } from '../src/lib/lora.js';
import { normalizeMuapiCatalog, normalizeReplicateModel, normalizeWavespeedCatalog, replicateInputSchema, patchStoredModelSchema } from '../src/lib/catalog.js';
import { parseRange } from '../src/lib/http.js';
import { muapi } from '../src/lib/providers/muapi.js';
import { replicate } from '../src/lib/providers/replicate.js';
import { wavespeed } from '../src/lib/providers/wavespeed.js';
import { normalizeStatus } from '../src/lib/providers.js';
import { handleGeneration } from '../src/routes/generate.js';
import { handleMisc } from '../src/routes/misc.js';
import { applyMigrations, createCtx, createEnv, req, withFetch } from './helpers/bindings.js';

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
  assert.equal(r.schema.steps.type, 'integer');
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
  assert.equal(params.num_outputs.type, 'integer');
  assert.equal(params.num_outputs.max, 4);
  assert.equal(params.go_fast.type, 'boolean');
  assert.deepEqual(defaults, { num_outputs: 1, go_fast: true });
});

test('Replicate schema normalization resolves $ref, allOf enums, x-order, and integer types', () => {
  const { params, defaults } = replicateInputSchema({
    openapi_schema: {
      components: {
        schemas: {
          model: { type: 'string', enum: ['dev', 'schnell'], title: 'model', description: 'An enumeration.' },
          aspect_ratio: { type: 'string', enum: ['1:1', '16:9', 'custom'], title: 'aspect_ratio', description: 'An enumeration.' },
          Input: {
            type: 'object',
            required: ['prompt'],
            properties: {
              seed: { type: 'integer', title: 'Seed', 'x-order': 3 },
              model: {
                allOf: [{ $ref: '#/components/schemas/model' }],
                default: 'dev',
                description: 'Which model to run inference with.',
                'x-order': 1,
              },
              aspect_ratio: {
                $ref: '#/components/schemas/aspect_ratio',
                default: '1:1',
                'x-order': 2,
              },
              prompt: { type: 'string', minLength: 1, 'x-order': 0 },
              width: { type: 'integer', minimum: 256, maximum: 1440, multipleOf: 16, 'x-order': 4 },
            },
          },
        },
      },
    },
  });
  assert.deepEqual(Object.keys(params), ['prompt', 'model', 'aspect_ratio', 'seed', 'width']);
  assert.deepEqual(params.model.options, ['dev', 'schnell']);
  assert.equal(params.model.description, 'Which model to run inference with.');
  assert.equal(params.model.default, 'dev');
  assert.deepEqual(params.aspect_ratio.options, ['1:1', '16:9', 'custom']);
  assert.equal(params.width.type, 'integer');
  assert.equal(params.width.multipleOf, 16);
  assert.deepEqual(defaults, { model: 'dev', aspect_ratio: '1:1' });
});

test('MuAPI schema normalization preserves const, typed enums, nested $ref items, numeric/string/array/object constraints, and unions', () => {
  const spec = {
    components: {
      schemas: {
        LoraItem: {
          type: 'object',
          required: ['path', 'scale'],
          additionalProperties: false,
          properties: {
            path: { type: 'string', minLength: 1 },
            scale: { type: 'number', minimum: 0, maximum: 4 },
          },
        },
        DemoRequest: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: { type: 'string', minLength: 3, maxLength: 500, pattern: '^[A-Za-z0-9 ]+$' },
            duration: { type: 'integer', const: 4, default: 4 },
            aspect_ratio: { type: 'string', const: '9:16', default: '16:9' },
            style: { anyOf: [{ type: 'string', enum: ['raw', 'vivid'] }, { type: 'null' }], default: null },
            image_url: { anyOf: [{ type: 'string', format: 'uri', minLength: 1, maxLength: 2083 }, { type: 'string' }, { type: 'null' }] },
            num_layers: { anyOf: [{ type: 'integer', minimum: 1, maximum: 8 }, { type: 'string', const: 'auto' }], default: 'auto' },
            stop: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }, { type: 'null' }] },
            strength: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1, multipleOf: 0.05 },
            lora_list: { type: 'array', items: { $ref: '#/components/schemas/LoraItem' }, minItems: 1, maxItems: 3, uniqueItems: true },
            metadata: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } },
            webhook_url: { type: 'string', format: 'uri' },
          },
        },
      },
    },
    paths: {
      '/api/v1/demo': {
        post: {
          requestBody: { content: { 'application/json': { schema: { $ref: '#/components/schemas/DemoRequest' } } } },
        },
      },
    },
  };
  const [row] = normalizeMuapiCatalog({ models: [{ name: 'demo', endpoint: '/api/v1/demo', category: 'Text to Image' }] }, spec);
  const s = row.schema;
  assert.equal(s.webhook_url, undefined);
  assert.equal(s.prompt.minLength, 3);
  assert.equal(s.prompt.maxLength, 500);
  assert.equal(s.prompt.pattern, '^[A-Za-z0-9 ]+$');
  assert.equal(s.duration.type, 'integer');
  assert.deepEqual(s.duration.options, [4]);
  // Contradictory upstream default aligns to the single declared const.
  assert.deepEqual(s.aspect_ratio.options, ['9:16']);
  assert.equal(s.aspect_ratio.default, '9:16');
  // Optional nullable enum omits default: null so select controls stay valid.
  assert.deepEqual(s.style.options, ['raw', 'vivid']);
  assert.equal(s.style.nullable, true);
  assert.equal(s.style.default, undefined);
  // [uri-string, plain-string, null] simplifies without over-constraining format: uri.
  assert.deepEqual(s.image_url, { type: 'string', nullable: true });
  // Multi-type unions preserve normalized branches for exact validation.
  assert.equal(s.num_layers.type, 'any');
  assert.equal(s.num_layers.anyOf.length, 2);
  assert.equal(s.stop.nullable, true);
  assert.equal(s.stop.anyOf.length, 2);
  assert.equal(s.strength.exclusiveMinimum, 0);
  assert.equal(s.strength.exclusiveMaximum, 1);
  assert.equal(s.strength.multipleOf, 0.05);
  assert.equal(s.lora_list.minItems, 1);
  assert.equal(s.lora_list.maxItems, 3);
  assert.equal(s.lora_list.uniqueItems, true);
  assert.equal(s.lora_list.items.$ref, 'LoraItem');
  assert.equal(s.lora_list.items.additionalProperties, false);
  assert.equal(s.lora_list.items.properties.path.required, true);
  assert.equal(s.lora_list.items.properties.scale.max, 4);
  assert.deepEqual(s.metadata.additionalProperties, { type: 'integer', min: 0 });
});

test('WaveSpeed schema normalization preserves $defs refs, x-order-properties, oneOf, type arrays, and item constraints', () => {
  const [row] = normalizeWavespeedCatalog({
    data: [{
      model_id: 'wavespeed-ai/demo/t2v',
      name: 'Demo',
      type: 'text-to-video',
      api_schema: {
        api_schemas: [{
          api_path: '/api/v3/wavespeed-ai/demo/t2v',
          request_schema: {
            $defs: {
              Weight: {
                type: 'object',
                required: ['path'],
                properties: { path: { type: 'string' }, scale: { type: 'number', minimum: 0, maximum: 2 } },
              },
            },
            'x-order-properties': ['prompt', 'duration', 'seed', 'loras'],
            required: ['prompt'],
            properties: {
              loras: { type: 'array', items: { $ref: '#/$defs/Weight' }, maxItems: 4 },
              seed: { type: ['integer', 'null'], minimum: -1 },
              duration: { oneOf: [{ const: 5 }, { const: 10 }], default: 5 },
              prompt: { type: 'string', minLength: 1 },
            },
          },
        }],
      },
    }],
  });
  assert.deepEqual(Object.keys(row.schema), ['prompt', 'duration', 'seed', 'loras']);
  assert.equal(row.schema.duration.type, 'integer');
  assert.deepEqual(row.schema.duration.options, [5, 10]);
  assert.equal(row.schema.seed.type, 'integer');
  assert.equal(row.schema.seed.nullable, true);
  assert.equal(row.schema.seed.min, -1);
  assert.equal(row.schema.loras.maxItems, 4);
  assert.equal(row.schema.loras.items.properties.path.required, true);
  assert.equal(row.schema.loras.items.properties.scale.max, 2);
});

test('patchStoredModelSchema backfills verified stale Replicate rows without overwriting live options', () => {
  const stale = {
    prompt: { type: 'string', required: true },
    model: { type: 'string', default: 'dev' },
    aspect_ratio: { type: 'string', default: '1:1' },
    output_format: { type: 'string', default: 'webp' },
    megapixels: { type: 'string', default: '1' },
    num_outputs: { type: 'number', min: 1, max: 4, default: 1 },
  };
  const patched = patchStoredModelSchema('replicate', 'd33pstatetech-stack/aznten-flux.1-dev-replicate', stale);
  assert.deepEqual(patched.model.options, ['dev', 'schnell']);
  assert.equal(patched.aspect_ratio.options.length, 12);
  assert.deepEqual(patched.output_format.options, ['webp', 'jpg', 'png']);
  assert.deepEqual(patched.megapixels.options, ['1', '0.25']);
  assert.equal(patched.num_outputs.type, 'integer');

  // Existing options are never overwritten.
  const custom = { ...stale, model: { type: 'string', options: ['custom-only'] } };
  const kept = patchStoredModelSchema('replicate', 'd33pstatetech-stack/aznten-flux.1-dev-replicate', custom);
  assert.deepEqual(kept.model.options, ['custom-only']);

  // Unverified or private models are untouched.
  assert.equal(patchStoredModelSchema('replicate', 'd33pstatetech-stack/aznten_replicate', stale), stale);
});

test('buildApiBody and validateParams enforce typed options, integers, bounds, strings, arrays, objects, and unions', () => {
  const schema = {
    prompt: { type: 'string', required: true, minLength: 3, maxLength: 10 },
    model: { type: 'string', options: ['dev', 'schnell'] },
    outputs: { type: 'integer', options: [1, 2, 4], required: true },
    megapixels: { type: 'string', options: ['1', '0.25'] },
    steps: { type: 'integer', min: 1, max: 50 },
    legacy_int: { type: 'number', integer: true, min: 0 },
    width: { type: 'integer', min: 256, max: 1440, multipleOf: 16 },
    scale: { type: 'number', exclusiveMinimum: 0, max: 1, step: 0.25 },
    code: { type: 'string', pattern: '^[A-Z]{3}$' },
    image_url: { type: 'string', format: 'uri' },
    tags: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 2, uniqueItems: true },
    cfg: {
      type: 'object',
      properties: { mode: { type: 'string', required: true }, count: { type: 'integer', min: 1 } },
      additionalProperties: false,
    },
    num_layers: { type: 'any', anyOf: [{ type: 'integer', min: 1, max: 8 }, { type: 'string', options: ['auto'] }] },
    stop: { type: 'any', anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], nullable: true },
    exclusive_choice: { type: 'integer', oneOf: [{ type: 'integer', max: 10 }, { type: 'integer', min: 10 }] },
  };

  const goodInput = buildApiBody({
    prompt: '😀😀😀',
    model: 'dev',
    outputs: '4',
    megapixels: '1',
    steps: '28',
    legacy_int: '3',
    width: '512',
    scale: '0.5',
    code: 'ABC',
    image_url: 'https://cdn.example.com/a.png',
    tags: '["one","two"]',
    cfg: '{"mode":"fast","count":"2"}',
    num_layers: '5',
    stop: null,
    exclusive_choice: '5',
  }, schema);
  assert.equal(goodInput.outputs, 4);
  assert.equal(goodInput.steps, 28);
  assert.equal(goodInput.width, 512);
  assert.deepEqual(goodInput.tags, ['one', 'two']);
  assert.deepEqual(goodInput.cfg, { mode: 'fast', count: 2 });
  assert.equal(goodInput.num_layers, 5);
  assert.equal(goodInput.stop, null);
  assert.deepEqual(validateParams(goodInput, schema), {});

  // 'auto' matches the second branch of num_layers.
  const autoBody = buildApiBody({ prompt: 'cat', outputs: 1, num_layers: 'auto', stop: ['END'] }, schema);
  assert.equal(autoBody.num_layers, 'auto');
  assert.deepEqual(validateParams(autoBody, schema), {});

  // Invalid values produce targeted per-field errors.
  const badInput = buildApiBody({
    prompt: '  ',
    model: 'turbo',
    outputs: '3',
    megapixels: 1,
    steps: '2.5',
    legacy_int: '1.2',
    width: '513',
    scale: '0',
    code: 'abc',
    image_url: 'r2://uploads/unresolved.png',
    tags: '["dup","dup"]',
    cfg: '{"mode":"fast","extra":1}',
    num_layers: 'bogus',
    stop: 123,
    exclusive_choice: '10',
  }, schema);
  const errs = validateParams(badInput, schema);
  assert.match(errs.prompt, /required/i);
  assert.match(errs.model, /options/i);
  assert.match(errs.outputs, /options/i);
  assert.match(errs.megapixels, /options/i);
  assert.match(errs.steps, /whole number/i);
  assert.match(errs.legacy_int, /whole number/i);
  assert.match(errs.width, /multiple of 16/i);
  assert.match(errs.scale, /greater than 0/i);
  assert.match(errs.code, /pattern/i);
  assert.match(errs.image_url, /storage references/i);
  assert.match(errs.tags, /duplicate/i);
  assert.match(errs.cfg, /unsupported property extra/i);
  assert.ok(errs.num_layers);
  assert.ok(errs.stop);
  assert.match(errs.exclusive_choice, /mutually exclusive/i);

  // Strict booleans, required minItems:0 arrays, and format-less media r2:// refs vs plain IDs.
  const edgeSchema = {
    flag: { type: 'boolean' },
    empty_ok: { type: 'array', required: true, minItems: 0 },
    images_list: { type: 'array' },
    video_id: { type: 'string', minLength: 11, maxLength: 11 },
  };
  const edgeOk = buildApiBody({ flag: 'false', empty_ok: [], images_list: ['https://cdn.example.com/a.png'], video_id: 'dQw4w9WgXcQ' }, edgeSchema);
  assert.equal(edgeOk.flag, false);
  assert.deepEqual(edgeOk.empty_ok, []);
  assert.deepEqual(validateParams(edgeOk, edgeSchema), {});

  const edgeBad = buildApiBody({ flag: 'maybe', empty_ok: [], images_list: ['r2://uploads/unresolved.png'], video_id: 'dQw4w9WgXcQ' }, edgeSchema);
  const edgeErrs = validateParams(edgeBad, edgeSchema);
  assert.match(edgeErrs.flag, /on or off/i);
  assert.match(edgeErrs.images_list, /storage references/i);
  assert.equal(edgeErrs.video_id, undefined);
});

/* ── provider payload building ───────────────────────────────────────── */

const SCHEMA = { prompt: { type: 'string', required: true }, steps: { type: 'number', default: 20 }, lora_list: { type: 'array' } };

test('muapi.buildPayload coerces params and merges the prompt', () => {
  const { payload, input } = muapi.buildPayload({ id: 'm1' }, { params: { steps: '28' }, prompt: 'a cat' }, SCHEMA);
  assert.deepEqual(payload, { steps: 28, prompt: 'a cat' });
  assert.equal(input, payload);
});

test('wavespeed.buildPayload matches the muapi contract', () => {
  const { payload, input } = wavespeed.buildPayload({ id: 'w1' }, { params: { steps: '30' }, prompt: 'p' }, SCHEMA);
  assert.deepEqual(payload, { steps: 30, prompt: 'p' });
  assert.equal(input, payload);
});

test('replicate.buildPayload wraps coerced input in {version, input}', () => {
  const model = { id: 'owner/repo', version_id: 'abc123' };
  const { payload, input } = replicate.buildPayload(model, { params: { steps: '4', go_fast: 'true' }, prompt: 'p' }, { steps: { type: 'number' }, go_fast: { type: 'boolean' } });
  assert.deepEqual(input, { steps: 4, go_fast: true, prompt: 'p' });
  assert.deepEqual(payload, { version: 'abc123', input });
});

test('replicate.buildPayload omits the version for the model route', () => {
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
  assert.equal(normalizeStatus('weird-new-state'), 'processing');
});

test('provider polls forward an optional abort signal', async () => {
  const env = { MUAPI_API_KEY: 'mu', REPLICATE_API_TOKEN: 'rep', WAVESPEED_API_KEY: 'wave' };
  const { signal } = new AbortController();
  const signals = [];
  const restore = withFetch(async (_url, init) => {
    signals.push(init.signal);
    return Response.json({ status: 'processing' });
  });
  try {
    for (const adapter of [muapi, replicate, wavespeed]) {
      assert.equal((await adapter.poll(env, 'fixture', { signal })).status, 'processing');
    }
    assert.deepEqual(signals, [signal, signal, signal]);
  } finally { restore(); }
});

test('parseRange handles full, open and suffix ranges and rejects bad ones', () => {
  assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseRange('bytes=500-', 1000), { start: 500, end: 999 });
  assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseRange('bytes=0-5000', 1000), { start: 0, end: 999 });
  assert.equal(parseRange('bytes=1000-', 1000), 'invalid');
  assert.equal(parseRange('bytes=-0', 1000), 'invalid');
  assert.equal(parseRange('bytes=', 1000), null);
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

test('generate preserves the HF revision in both the provider payload and history', async () => {
  const env = createEnv({ REPLICATE_API_TOKEN: 'rep-test', HUGGINGFACE_API_KEY: 'hf-test', HF_PROXY_REPO_ALLOWLIST: 'owner/weights' });
  applyMigrations(env.DB);
  await env.DB.prepare('INSERT INTO models (provider, id, name, version_id) VALUES (?, ?, ?, ?)')
    .bind('replicate', 'owner/model', 'Model', 'ver-123').run();
  const calls = [];
  const restore = withFetch(async (url, init) => {
    calls.push({ url, init });
    return Response.json({ id: 'pred-hf' }, { status: 201 });
  });
  try {
    const weights = 'https://huggingface.co/owner/weights/resolve/v1.2/weights/my%20lora.safetensors?download=true';
    const request = req('/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      provider: 'replicate', modelId: 'owner/model', params: { lora_list: [weights] },
    }) });
    const url = new URL(request.url);
    const ctx = createCtx();
    assert.equal((await handleGeneration(request, env, url.pathname, url, ctx)).status, 200);
    await ctx.settle();
    assert.equal(calls.length, 1);
    const { version, input } = JSON.parse(calls[0].init.body);
    assert.equal(version, 'ver-123');
    const proxy = new URL(input.lora_list[0].path);
    assert.equal(proxy.pathname, '/api/hf/file');
    assert.deepEqual(Object.fromEntries(proxy.searchParams), { repo: 'owner/weights', ref: 'v1.2', file: 'weights/my lora.safetensors' });
    const row = await env.DB.prepare('SELECT input_json FROM runs WHERE external_job_id = ?').bind('pred-hf').first();
    assert.deepEqual(JSON.parse(row.input_json), input);
  } finally { restore(); }
});

test('HF proxy forwards validated revisions, preserves path checks, and keeps private caching', async () => {
  const env = { HUGGINGFACE_API_KEY: 'hf-test', HF_PROXY_REPO_ALLOWLIST: 'owner/*' };
  const fetched = [];
  const restore = withFetch(async (url, init) => {
    fetched.push(String(url));
    assert.equal(init.headers.Authorization, 'Bearer hf-test');
    return new Response('weight data');
  });
  const proxy = (params) => {
    const request = req(`/api/hf/file?${new URLSearchParams({ repo: 'owner/weights', file: 'weights/my lora.safetensors', ...params })}`);
    const url = new URL(request.url);
    return handleMisc(request, env, url.pathname, url);
  };
  try {
    const pinned = await proxy({ ref: 'v1.2' });
    assert.equal(pinned.status, 200);
    assert.equal(pinned.headers.get('Cache-Control'), 'private, max-age=3600');
    assert.equal((await proxy({})).status, 200);
    assert.equal((await proxy({ ref: 'release/v1' })).status, 400);
    assert.equal((await proxy({ ref: '..' })).status, 400);
    assert.equal((await proxy({ file: 'dir/../weights' })).status, 400);
    assert.equal((await proxy({ repo: 'other/weights' })).status, 403);
    assert.deepEqual(fetched, [
      'https://huggingface.co/owner/weights/resolve/v1.2/weights/my%20lora.safetensors',
      'https://huggingface.co/owner/weights/resolve/main/weights/my%20lora.safetensors',
    ]);
  } finally { restore(); }
});
