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
export const DEFAULT_LLM_BASE_URL = 'https://openrouter.ai/api/v1';

export const DEFAULT_LLM_PROVIDERS = [
  { provider: 'explabs', apiKeyEnv: 'EXPLABS_API_KEY', baseUrl: 'https://api.experientiallabs.ai/v1', model: 'glm-5.3-flash-abliterated', apiKey: '' },
  { provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', model: 'liquid/lfm-2.5-2.6b:free', apiKey: '' },
  { provider: 'openrouter', apiKeyEnv: 'OPENROUTER_API_KEY', baseUrl: 'https://openrouter.ai/api/v1', model: 'openrouter/free', apiKey: '' },
  { provider: 'venice', apiKeyEnv: 'VENICE_API_KEY', baseUrl: 'https://api.venice.ai/api/v1', model: 'venice-uncensored', apiKey: '' },
];

/** Timeouts. A stalled upstream must never hold the Worker (or the browser) open. */
export const CONNECT_TIMEOUT_MS = 20000;
export const IDLE_TIMEOUT_MS = 20000;
export const TOTAL_TIMEOUT_MS = 120000;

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

/** null when the base URL is usable, otherwise a readable reason. */
export function validateLlmBaseUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return 'baseUrl is required';
  let u;
  try { u = new URL(value); } catch { return 'baseUrl must be a valid absolute URL'; }
  if (u.protocol !== 'https:') return 'baseUrl must use https://';
  if (u.username || u.password) return 'baseUrl must not embed credentials';
  if (u.search || u.hash) return 'baseUrl must not carry a query string or fragment';
  return null;
}

/**
 * The stored key behind an unchanged (`***`) provider row.
 *
 * `apiKeyFrom` is the row's position in the *stored* chain, sent by a client
 * that tracks its own reordering. Without it, an identical base URL + model
 * wins over the array position: matching by position alone hands one
 * provider's key to another after a reorder or a delete, and the next
 * enhancement would send it to the wrong host.
 */
function storedKeyFor(stored, incoming, index, baseUrl) {
  if (!Array.isArray(stored) || !stored.length) return '';
  const ref = incoming && incoming.apiKeyFrom;
  if (Number.isInteger(ref) && ref >= 0 && ref < stored.length) return String(stored[ref].apiKey || '');
  const model = String((incoming && incoming.model) || '').trim();
  const same = stored.find((s) => String(s.baseUrl || '').replace(/\/$/, '') === baseUrl && String(s.model || '').trim() === model);
  if (same) return String(same.apiKey || '');
  return String((stored[index] && stored[index].apiKey) || '');
}

/**
 * The stored (unredacted) key a provider test may use.
 * A row that was never saved with a key (`apiKey: ''`) only ever gets one
 * from an exact base URL + model match: falling back to the array position
 * would test a new row against another provider's stored key.
 */
export function resolveStoredTestKey(stored, provider, index, { allowIndex = false } = {}) {
  if (!Array.isArray(stored) || !stored.length) return '';
  const ref = provider && provider.apiKeyFrom;
  if (Number.isInteger(ref) && ref >= 0 && ref < stored.length) return String(stored[ref].apiKey || '');
  const baseUrl = String((provider && provider.baseUrl) || '').replace(/\/$/, '');
  const model = String((provider && provider.model) || '').trim();
  const same = stored.find((s) => String(s.baseUrl || '').replace(/\/$/, '') === baseUrl && String(s.model || '').trim() === model);
  if (same) return String(same.apiKey || '');
  return allowIndex ? String((stored[index] && stored[index].apiKey) || '') : '';
}

/**
 * Persist the chain. Returns { providers (redacted), errors }.
 * Keys are stored in D1 in plaintext — acceptable for a single-operator tool
 * behind Cloudflare Access, and documented as such in the README.
 */
export async function saveLLMConfig(env, incoming) {
  const existing = await getLLMConfig(env);
  const stored = existing.providers || [];
  const errors = [];
  const providers = (incoming.providers || []).map((p, i) => {
    const baseUrl = String(p.baseUrl || DEFAULT_LLM_BASE_URL).trim().replace(/\/$/, '');
    const invalid = validateLlmBaseUrl(baseUrl);
    if (invalid) { errors.push(`providers[${i}]: ${invalid}`); return null; }
    let apiKey = String(p.apiKey || '').trim();
    if (apiKey === '***') apiKey = storedKeyFor(stored, p, i, baseUrl);
    const out = { baseUrl, model: String(p.model || '').trim(), apiKey };
    const named = String(p.apiKeyEnv || '').trim();
    if (/^[A-Z][A-Z0-9_]*$/.test(named)) out.apiKeyEnv = named;
    const label = String(p.provider || '').trim();
    if (label) out.provider = label;
    return out;
  }).filter(Boolean).filter((p) => p.model);
  const toSave = { providers };
  if (!errors.length) {
    await env.DB.prepare("INSERT OR REPLACE INTO llm_config (id, json, updated_at) VALUES (1, ?, datetime('now'))").bind(JSON.stringify(toSave)).run();
  }
  return { ...redactLLMConfig(toSave), errors };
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

function readWithTimeout(reader, ms, label) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error(label)), ms);
    reader.read().then(
      (v) => { clearTimeout(to); resolve(v); },
      (e) => { clearTimeout(to); reject(e); },
    );
  });
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error(label)), ms);
    Promise.resolve(promise).then(
      (v) => { clearTimeout(to); resolve(v); },
      (e) => { clearTimeout(to); reject(e); },
    );
  });
}

/**
 * Turn an upstream SSE body into a normalised SSE stream of content deltas.
 *
 * Nothing is emitted until the first `content` token arrives, and `first`
 * resolves to false when the upstream ends without producing any — which is
 * what lets `callLLM` fall through to the next provider *before* the response
 * headers are sent. Only `content` reaches the wire: `reasoning_content` is
 * accumulated separately and never shown or stored.
 *
 * Returns { stream, first, result, error }.
 */
function pipeContentStream(res, { idleTimeoutMs, totalTimeoutMs, onToken, abort }) {
  const encoder = new TextEncoder();
  const acc = createAccumulator();
  let actualModel = '';
  let settleFirst;
  const first = new Promise((resolve) => { settleFirst = resolve; });
  let settled = false;
  const settle = (v) => { if (!settled) { settled = true; settleFirst(v); } };
  let controller = null;
  let reader = null;
  let closed = false;
  let failure = null;

  const stream = new ReadableStream({
    start(c) { controller = c; },
    cancel() {
      closed = true;
      try { if (reader) reader.cancel(); } catch { /* ignore */ }
    },
  });

  const result = (async () => {
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const deadline = Date.now() + totalTimeoutMs;
    try {
      for (;;) {
        if (closed) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(`LLM stream exceeded the overall deadline (${totalTimeoutMs}ms)`);
        const { done, value } = await readWithTimeout(reader, Math.min(idleTimeoutMs, remaining), `LLM stream idle for ${idleTimeoutMs}ms`);
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const d = line.slice(5).trim();
          if (!d || d === '[DONE]') continue;
          let j = null;
          try { j = JSON.parse(d); } catch { continue; }
          const before = acc.content.length;
          accumulateDelta(acc, j.choices && j.choices[0] && j.choices[0].delta);
          if (j.model) actualModel = j.model;
          const delta = acc.content.slice(before);
          if (!delta || closed) continue;
          // The first content token is the point of no return for the caller.
          settle(true);
          controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`));
        }
        if (onToken) onToken(acc.content);
      }
      if (!acc.content) {
        failure = 'Empty LLM response';
        settle(false);
        if (!closed) { try { controller.close(); } catch { /* ignore */ } }
        return { content: '', actualModel: actualModel || '' };
      }
      settle(true);
      if (!closed) { try { controller.close(); } catch { /* ignore */ } }
      return { content: acc.content, actualModel: actualModel || '' };
    } catch (e) {
      failure = String((e && e.message) || e);
      settle(false);
      try { if (abort) abort(); } catch { /* ignore */ }
      try { if (reader) await reader.cancel(); } catch { /* ignore */ }
      if (!closed) { try { controller.error(e); } catch { /* ignore */ } }
      throw e;
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
  })();

  return {
    stream,
    first,
    result,
    get error() { return failure; },
  };
}

/**
 * Call the first LLM provider that answers with a usable completion.
 *
 * Non-streaming: resolves { ok, content, providerUsed, modelUsed, actualModel }.
 * Streaming: resolves as soon as a provider has produced its first content
 * token, with { ok, stream, result, providerUsed, modelUsed } — `stream` is a
 * normalised SSE body and `result` resolves to { content, actualModel } when
 * the upstream ends. A provider that answers with nothing never reaches the
 * caller, so the chain still falls through.
 */
export async function callLLM(env, {
  systemPrompt, userPrompt, stream = false, onToken, origin = '',
  idleTimeoutMs = IDLE_TIMEOUT_MS, totalTimeoutMs = TOTAL_TIMEOUT_MS,
} = {}) {
  const cfg = await getLLMConfig(env);
  const tried = [];
  let lastErr = null;
  for (const p of cfg.providers) {
    const baseUrl = String(p.baseUrl || DEFAULT_LLM_BASE_URL).replace(/\/$/, '');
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
      lastErr = e.name === 'AbortError' ? `Timeout ${CONNECT_TIMEOUT_MS}ms` : e.message;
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
      let j = null;
      try { j = await withTimeout(res.json(), idleTimeoutMs, `LLM response idle for ${idleTimeoutMs}ms`); }
      catch (e) { lastErr = String((e && e.message) || e); tried.push(`${p.model} @ ${baseUrl} → ${lastErr}`); continue; }
      const content = j?.choices?.[0]?.message?.content || '';
      if (!content) { lastErr = 'Empty LLM response'; tried.push(`${p.model} @ ${baseUrl} → ${lastErr}`); continue; }
      return { ok: true, content, providerUsed: baseUrl, modelUsed: p.model, actualModel: j.model || p.model };
    }
    if (!res.body) { lastErr = 'Empty LLM response'; tried.push(`${p.model} @ ${baseUrl} → ${lastErr}`); continue; }
    const piped = pipeContentStream(res, {
      idleTimeoutMs, totalTimeoutMs, onToken, abort: () => ctrl.abort(),
    });
    const produced = await piped.first;
    if (!produced) {
      lastErr = piped.error || 'Empty LLM response';
      tried.push(`${p.model} @ ${baseUrl} → ${String(lastErr).slice(0, 200)}`);
      continue;
    }
    return { ok: true, stream: piped.stream, result: piped.result, providerUsed: baseUrl, modelUsed: p.model };
  }
  return { ok: false, error: String(lastErr || 'All LLM providers failed'), tried };
}

/**
 * One tiny non-streaming call, used by POST /api/llm-config/test.
 * Never persists anything and never falls through to another provider.
 */
export async function testLlmProvider(env, provider, { prompt = 'Reply with the single word: ok', timeoutMs = 15000 } = {}) {
  const baseUrl = String((provider && provider.baseUrl) || '').replace(/\/$/, '');
  const invalid = validateLlmBaseUrl(baseUrl);
  if (invalid) return { ok: false, error: invalid };
  const model = String((provider && provider.model) || '').trim();
  if (!model) return { ok: false, error: 'model is required' };
  const apiKey = resolveProviderApiKey(provider, env);
  if (!apiKey) return { ok: false, error: 'No API key for this provider (set apiKey or its apiKeyEnv secret)' };
  const started = Date.now();
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, 'X-Title': 'subq-studio' },
      body: JSON.stringify({ model, stream: false, max_tokens: 32, messages: [{ role: 'user', content: String(prompt).slice(0, 500) }] }),
    });
    const text = await res.text().catch(() => '');
    let j = null;
    try { j = JSON.parse(text); } catch { j = null; }
    const latency = Date.now() - started;
    if (!res.ok) {
      const msg = (j && (j.error?.message || j.error)) || text || `HTTP ${res.status}`;
      return { ok: false, error: String(msg).slice(0, 500), status: res.status, latency_ms: latency, providerUsed: baseUrl, model };
    }
    const content = String(j?.choices?.[0]?.message?.content || '');
    if (!content) return { ok: false, error: 'Empty LLM response', latency_ms: latency, providerUsed: baseUrl, model };
    return { ok: true, providerUsed: baseUrl, model, actualModel: j.model || model, content: content.slice(0, 200), latency_ms: latency };
  } catch (e) {
    return {
      ok: false,
      error: e && e.name === 'AbortError' ? `Timeout after ${timeoutMs}ms` : String((e && e.message) || e),
      latency_ms: Date.now() - started,
      providerUsed: baseUrl,
      model,
    };
  } finally {
    clearTimeout(to);
  }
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
