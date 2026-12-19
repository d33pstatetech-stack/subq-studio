/**
 * Prompt enhancer: the LLM fallback chain, prompt templates and persistence.
 *
 * Consolidates the three near-identical copies that lived in each app's
 * worker. The behaviour that was worth keeping, in one place:
 *   - provider chain order IS priority (first that answers wins)
 *   - apiKeyEnv names the secret per host (no baseUrl sniffing)
 *   - only `content` deltas are accumulated, never `reasoning_content`
 *   - a 200-with-refusal is rejected rather than stored as an enhancement
 *   - modality picks the image vs video vs generic template
 */
import { insertEnhancement } from './http.js';

// ─────────────────────────── LLM provider chain ───────────────────────────
export const DEFAULT_LLM_PROVIDERS = [
  { provider: 'explabs', apiKeyEnv: 'EXPLABS_API_KEY', baseUrl: 'https://api.experientiallabs.ai/v1', model: 'glm-5.3-flash-abliterated', apiKey: '' },
  { provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', model: 'liquid/lfm-2.5-2.6b:free', apiKey: '' },
  { provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free', apiKey: '' },
  { provider: 'venice', apiKeyEnv: 'VENICE_API_KEY', baseUrl: 'https://api.venice.ai/api/v1', model: 'venice-uncensored', apiKey: '' },
];

/**
 * Resolution order:
 *   1. p.apiKey   - explicitly stored key (redacted as *** on read)
 *   2. p.apiKeyEnv - the named Worker secret
 *   3. legacy venice.ai sniff, for rows written before apiKeyEnv existed
 */
export function resolveProviderApiKey(p, env) {
  const explicit = String((p && p.apiKey) || '').trim();
  if (explicit && explicit !== '***') return explicit;
  const named = String((p && p.apiKeyEnv) || '').trim();
  if (named && env && typeof env === 'object') return env[named] ? String(env[named]) : '';
  const isVenice = String((p && p.baseUrl) || '').includes('venice.ai');
  return ((isVenice ? env.VENICE_API_KEY : env.OPENROUTER_API_KEY) || '');
}

export async function getLLMConfig(env) {
  try {
    const row = await env.DB.prepare('SELECT json FROM llm_config WHERE id=1').first();
    if (row && row.json) {
      const cfg = JSON.parse(row.json);
      if (cfg.providers && cfg.providers.length) return cfg;
    }
  } catch { /* no table or no row */ }
  return { providers: DEFAULT_LLM_PROVIDERS.map((p) => ({ ...p })) };
}

export function redactLLMConfig(cfg) {
  return { providers: (cfg.providers || []).map((p) => ({ ...p, apiKey: p.apiKey ? '***' : '' })) };
}

export async function saveLLMConfig(env, incoming) {
  const existing = await getLLMConfig(env);
  const providers = (incoming.providers || []).map((p, i) => {
    let apiKey = String(p.apiKey || '').trim();
    if (apiKey === '***' && existing.providers[i]) apiKey = existing.providers[i].apiKey;
    const out = {
      baseUrl: String(p.baseUrl || 'https://openrouter.ai/api/v1').trim().replace(/\/$/, ''),
      model: String(p.model || '').trim(),
      apiKey,
    };
    const named = String(p.apiKeyEnv || '').trim();
    if (/^[A-Z][A-Z0-9_]*$/.test(named)) out.apiKeyEnv = named;
    const label = String(p.provider || '').trim();
    if (label) out.provider = label;
    return out;
  }).filter((p) => p.model);
  const toSave = { providers };
  await env.DB.prepare('INSERT OR REPLACE INTO llm_config (id, json, updated_at) VALUES (1, ?, datetime("now"))').bind(JSON.stringify(toSave)).run();
  return redactLLMConfig(toSave);
}

// ─────────────────────────── Prompt templates ───────────────────────────
export const MODEL_PRESETS = {
  seedance: `Seedance models: Convert to screenplay format with [Shot Type] + [Subject] + [Action] + temporal transitions + [Lighting] + [Audio cues]. Use @image1..@image9 for omni_reference when images are provided. Duration 4-15s, aspect 21:9/16:9/4:3/1:1/3:4/9:16.`,
  wan: `Wan models: Use lightweight prompt per replicate_docs — resolution 480p/720p/1080p, aspect adaptive or 16:9/9:16/1:1/4:3/3:4 (ignored when image provided), duration 2-30s, enable_prompt_expansion when prompt is short.`,
  minimax: `MiniMax models: Convert to timecoded format with [0s-3s] event structure, present tense action verbs, last_image_url when image-to-video.`,
  kling: `Kling/Luma models: Natural language + key motion descriptors (dolly, pan, orbital), keep concise.`,
  default: '',
};

const ENHANCER_TEMPLATE_VIDEO = `refine the following [Media Generation Type] prompt, specifically to optimize it for [Model]. This should include determining the optimal prompt length, or at least the ideal minimum and maximum word counts, determining whether the model excels with keyword based prompts or full narrative descriptions, what types of prompts work best (describe everything vs just describe movement, etc), whether it accepts timestamp direction (at 00:05, do this, at 00:10 do that, etc) and if it does add these timestamp directions based on the total length of the video (as input by the user) and estimating the time it would take for the described actions in the scene to take place, determine if a certain camera lens or videography style works well if called out for the specific model, translate any vague camera movement directions into videographer jargon (dolly out, orbital, chase cam, etc).  The video will be generated at [resolution] and [aspect ratio] (only include this if it would benefit the prompt for this model).
if [Model] includes audio generation, insert appropriate sound effect cues and format any dialogue into the most AI friendly format.`;

const ENHANCER_TEMPLATE_IMAGE = `refine the following [Media Generation Type] prompt, specifically to optimize it for a still-image model ([Model]). This should include determining the optimal prompt length, or at least the ideal minimum and maximum word counts, and whether the model excels with keyword based prompts or full narrative descriptions. Then describe what makes a single still frame read correctly: the subject and its defining attributes, composition and framing, camera position and angle, a lens or focal length that suits the subject and the framing, lighting direction and quality, colour palette, medium or artistic style, and the level of fine detail. If a specific still-photography or illustration convention suits this model (shot on 85mm, shallow depth of field, studio lighting, rim light, hyper-detailed, flat vector, film grain, etc) name it explicitly.
This target produces a SINGLE STILL IMAGE. Do not write timestamps or timecodes, do not write a duration or a length in seconds, do not write camera-movement timelines, do not write shot lists, and do not describe anything unfolding over time. If the source prompt describes motion or a change across time, resolve it into one decisive frozen moment: choose the single frame that best conveys the intent and describe that frame as a static scene. Motion that is only meaningful inside a still frame (hair in wind, splashing water, a blurred passing figure) is fine, but as a frozen instant rather than a progression.
The image will be generated at [resolution] and [aspect ratio] (only include this if it would benefit the prompt for this model).`;

const ENHANCER_TEMPLATE_GENERIC = `refine the following [Media Generation Type] prompt, specifically to optimize it for [Model]. This should include determining the optimal prompt length, or at least the ideal minimum and maximum word counts, and whether the model excels with keyword based prompts or full narrative descriptions, plus the structure this specific model expects. Add no timestamps, timecodes, camera-movement timelines or shot lists. If the model generates audio, insert appropriate sound effect cues and format any dialogue into the most AI friendly format.`;

/** Build the system prompt for a target model + modality. */
export function buildEnhancerSystemPrompt(rawPrompt, ctx = {}) {
  const { model, mediaType, aspectRatio, resolution, duration, hasAudio, guideBlock } = ctx;
  const isVideo = /video/.test(String(mediaType || ''));
  const isImage = /image/.test(String(mediaType || ''));
  const isAudio = /audio/.test(String(mediaType || ''));
  let template = isVideo ? ENHANCER_TEMPLATE_VIDEO : isImage ? ENHANCER_TEMPLATE_IMAGE : ENHANCER_TEMPLATE_GENERIC;
  template = template
    .replaceAll('[Media Generation Type]', mediaType || 'image')
    .replaceAll('[Model]', model || 'the selected model')
    .replaceAll('[resolution]', resolution || 'the model default')
    .replaceAll('[aspect ratio]', aspectRatio || 'the model default');
  const parts = [template];
  const preset = presetFor(model, mediaType);
  if (preset) parts.push(preset);
  if (duration) parts.push(`Target duration: ${duration}s.`);
  if (hasAudio && !isAudio) parts.push('This model can generate audio: include sound cues and format dialogue cleanly.');
  if (guideBlock) parts.push(`Model-specific prompting guide (follow it):\n${guideBlock}`);
  parts.push('Return ONLY the refined prompt text. No preamble, no explanation, no markdown fences.');
  return parts.join('\n\n');
}

function presetFor(modelId, mediaType) {
  const id = String(modelId || '').toLowerCase();
  if (id.includes('seedance')) return MODEL_PRESETS.seedance;
  if (id.includes('wan')) return MODEL_PRESETS.wan;
  if (id.includes('minimax') || id.includes('hailuo')) return MODEL_PRESETS.minimax;
  if (id.includes('kling') || id.includes('luma')) return MODEL_PRESETS.kling;
  return /video/.test(String(mediaType || '')) ? '' : MODEL_PRESETS.default;
}

// ─────────────────────────── Stream accumulation ───────────────────────────
// Reasoning models stream `reasoning_content` alongside `content`. Only
// `content` is the answer; mixing them stored chain-of-thought as the prompt.
export function createAccumulator() {
  return { content: '', reasoning: '' };
}

export function accumulateDelta(acc, delta) {
  if (!acc || !delta) return acc;
  if (typeof delta.content === 'string' && delta.content) acc.content += delta.content;
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) acc.reasoning += delta.reasoning_content;
  else if (typeof delta.reasoning === 'string' && delta.reasoning) acc.reasoning += delta.reasoning;
  return acc;
}

// ─────────────────────────── Refusal guard ───────────────────────────
const MIN_NONSPACE = 24;
const REFUSAL_OPENERS = [
  "i'm sorry", 'i am sorry', 'sorry, but', 'i apologize', 'i apologise',
  'i cannot', 'i can not', "i can't", 'i cant', "i won't", 'i will not',
  "i'm not able to", 'i am not able to', "i'm unable to", 'i am unable to',
  'i must decline', 'i have to decline', 'i must refuse', 'i cannot assist',
  "i can't assist", 'i cannot help', "i can't help", 'i cannot provide',
  "i can't provide", 'i cannot fulfill', "i can't fulfill", 'i cannot comply',
  "i can't comply", 'i do not feel comfortable', "i don't feel comfortable",
  'i must inform you', 'as an ai language model', "i'm an ai", 'i am an ai',
];

/** Returns null when the text is a real refinement, or a reason string. */
export function enhancementRejectReason(enhanced, rawPrompt) {
  const text = String(enhanced || '').trim();
  if (!text) return 'empty';
  const norm = text.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  const head = norm.slice(0, 60).replace(/^[\s"'`*_>(\[-]+/, '');
  const openerAt = REFUSAL_OPENERS.find((p) => head.includes(p));
  const quotedBefore = openerAt && /["'\u201c\u201d]/.test(norm.slice(0, norm.indexOf(openerAt)));
  if (openerAt && !quotedBefore) return 'refusal';
  const nonSpace = text.replace(/\s+/g, '').length;
  const rawLen = String(rawPrompt || '').trim().length;
  if (nonSpace < MIN_NONSPACE && rawLen >= MIN_NONSPACE) return 'too_short';
  if (rawLen >= 80 && text.length < rawLen * 0.4) return 'too_short';
  return null;
}

// ─────────────────────────── Provider call ───────────────────────────
const CONNECT_TIMEOUT_MS = 15000;

/**
 * Walk the provider chain once. One implementation for buffered and
 * streaming calls — the enhance route used to carry a second, drifting copy
 * of this loop for SSE.
 *
 * Buffered:   callLLM(env, {systemPrompt, userPrompt}) -> {ok, content, …}
 * Streaming:  const r = await callLLM(env, {…, stream: true});
 *             if (r.ok) { const {content, actualModel} = await r.consume(onChunk) }
 *
 * `consume(onChunk)` is meant to run inside a ReadableStream's start(): it
 * reads the upstream body, hands every raw chunk to onChunk immediately, and
 * resolves with the accumulated answer. A 15s connect timeout applies to the
 * initial fetch only (matching the previous apps); a stalled body read is the
 * client's disconnect problem, as before.
 *
 * @returns {Promise<{ok, content?, providerUsed?, modelUsed?, actualModel?, consume?, error?, tried?}>}
 */
export async function callLLM(env, { systemPrompt, userPrompt, stream = false, origin = '' }) {
  const cfg = await getLLMConfig(env);
  const tried = [];
  let lastErr = null;
  for (const p of cfg.providers) {
    const baseUrl = String(p.baseUrl || 'https://openrouter.ai/api/v1').replace(/\/$/, '');
    const apiKey = resolveProviderApiKey(p, env);
    if (!apiKey) { tried.push(`${p.model} @ ${baseUrl} → Missing API key`); lastErr = 'Missing API key'; continue; }
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), CONNECT_TIMEOUT_MS);
    let res;
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          ...(origin ? { 'HTTP-Referer': origin } : {}),
          'X-Title': 'subq-studio',
        },
        body: JSON.stringify({
          model: p.model,
          stream,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        }),
      });
    } catch (e) {
      clearTimeout(to);
      lastErr = e.name === 'AbortError' ? `Timeout ${CONNECT_TIMEOUT_MS / 1000}s` : e.message;
      tried.push(`${p.model} @ ${baseUrl} → ${lastErr}`);
      continue;
    }
    clearTimeout(to);
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      let j = null;
      try { j = JSON.parse(txt); } catch { j = null; }
      lastErr = (j && (j.error?.message || j.error)) || txt || `HTTP ${res.status}`;
      tried.push(`${p.model} @ ${baseUrl} → ${String(lastErr).slice(0, 200)}`);
      continue;
    }

    if (!stream) {
      const j = await res.json().catch(() => null);
      const content = j?.choices?.[0]?.message?.content || '';
      if (!content) { lastErr = 'Empty LLM response'; tried.push(`${p.model} @ ${baseUrl} → ${lastErr}`); continue; }
      return { ok: true, content, providerUsed: baseUrl, modelUsed: p.model, actualModel: j.model || p.model };
    }

    // Streaming: hand back a consumer the caller drives inside its own stream.
    const upstream = res;
    const acc = createAccumulator();
    let actualModel = p.model;
    const consume = async (onChunk) => {
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (onChunk) { try { onChunk(value); } catch { /* a closed client stream must not lose the answer */ } }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const d = line.slice(6).trim();
          if (d === '[DONE]' || !d) continue;
          try {
            const j = JSON.parse(d);
            accumulateDelta(acc, j.choices?.[0]?.delta);
            if (j.model) actualModel = j.model;
          } catch { /* partial chunk */ }
        }
      }
      return { content: acc.content, actualModel };
    };
    return { ok: true, consume, providerUsed: baseUrl, modelUsed: p.model };
  }
  return { ok: false, error: String(lastErr || 'All LLM providers failed'), tried };
}

/** Persist a successful enhancement (only when it is not a refusal). */
export async function persistEnhancement(env, { rawPrompt, content, model, providerUsed, actualModel, params, kind = 'enhanced', guideKey }) {
  const reject = enhancementRejectReason(content, rawPrompt);
  if (reject) return { historyId: null, rejected: reject };
  const historyId = await insertEnhancement(env, {
    source_app: 'studio', kind,
    raw_prompt: rawPrompt, enhanced: content,
    target_provider: model.provider, target_model: model.id,
    params: params || {}, llm_provider: providerUsed, llm_model: actualModel,
    template_version: guideKey ? 'atlas:' + guideKey : 'v1',
    retrieval_refs: guideKey ? [{ kind: 'prompt-atlas', guide_key: guideKey }] : [],
  });
  return { historyId, rejected: null };
}
