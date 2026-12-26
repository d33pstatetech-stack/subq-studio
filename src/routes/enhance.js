/**
 * Enhancer routes.
 *
 *   POST /api/enhance    {rawPrompt, provider, modelId, params, modality, stream?}
 *   POST /api/optimize   alias with the {prompt, target_model, parameters} contract
 *   GET  /api/prompts    ?kind=&limit=  saved enhancements
 *   GET  /api/llm-config
 *   PUT  /api/llm-config {config:{providers:[...]}}
 *   POST /api/llm-config/test {provider|index, prompt?}
 *   GET  /api/guides
 *
 * Streaming contract (unchanged from the apps, so clients port cleanly):
 *   SSE chunks with OpenAI shape `data: {"choices":[{"delta":{"content":"…"}}]}`,
 *   a final `data: {"history_id":N}` event, then `data: [DONE]`.
 *   Headers X-Provider-Used / X-Model-Used carry provenance.
 *
 * The streaming path and the buffered path are the same `callLLM`: it buffers
 * until a provider produces its first content token, so a provider that answers
 * with nothing still falls through to the next one before any header is sent.
 */
import { json, readJson, intParam } from '../lib/http.js';
import {
  callLLM, buildEnhancerSystemPrompt, persistEnhancement,
  getLLMConfig, redactLLMConfig, saveLLMConfig, testLlmProvider, resolveStoredTestKey,
  enhancementRejectReason,
} from '../lib/enhancer.js';
import { getPromptGuide, resolveGuideKey } from '../lib/prompt-guides.js';

function deriveMediaType(model, override) {
  if (override === 'image' || override === 'video' || override === 'audio') return override === 'audio' ? 'audio generation' : override;
  const g = String(model.group_of || '').toLowerCase();
  if (g === 'video') return 'video';
  if (g === 'image') return 'image';
  if (g === 'audio') return 'audio generation';
  if (g === '3d') return '3d';
  const hay = `${model.id} ${model.category || ''}`.toLowerCase();
  if (/video|i2v|t2v|animate|motion/.test(hay)) return 'video';
  if (/audio|speech|music|tts|voice/.test(hay)) return 'audio generation';
  return 'image';
}

/** The provider entry a test request refers to, with its stored key resolved. */
function resolveTestProvider(body, cfg) {
  const stored = cfg.providers || [];
  if (body && body.provider && typeof body.provider === 'object') {
    const p = { ...body.provider };
    if (String(p.apiKey || '') === '***' || !p.apiKey) {
      const key = resolveStoredTestKey(stored, p, Number(body.index), { allowIndex: String(p.apiKey || '') === '***' });
      if (key) p.apiKey = key;
    }
    return p;
  }
  const index = Number(body && body.index);
  if (Number.isInteger(index) && stored[index]) return { ...stored[index] };
  return null;
}

export async function handleEnhance(request, env, path, url) {
  if ((path === '/api/enhance' || path === '/api/optimize') && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const isOptimize = path === '/api/optimize';
    const rawPrompt = String(body.rawPrompt || body.prompt || '').trim();
    const providerName = String(body.provider || body.target_provider || '').trim().toLowerCase();
    const modelId = String(body.modelId || body.target_model || body.model || '').trim();
    const userParams = body.params || body.parameters || {};
    const wantsJson = isOptimize || (request.headers.get('Accept') || '').includes('application/json') || body.stream === false;
    if (!rawPrompt) return json({ error: 'rawPrompt/prompt is required' }, 400);
    if (!modelId) return json({ error: 'modelId/target_model is required' }, 400);
    // Two providers can share a model id; an unqualified lookup could enhance
    // for the wrong one, so the provider is required (the client always sends it).
    if (!providerName) return json({ error: 'provider/target_provider is required' }, 400);

    const model = await env.DB.prepare('SELECT * FROM models WHERE provider = ? AND id = ? LIMIT 1')
      .bind(providerName, modelId).first();
    if (!model) return json({ error: 'Model not found' }, 404);

    const requestedModality = body.modality === 'image' || body.modality === 'video' ? body.modality : null;
    const mediaType = deriveMediaType(model, requestedModality);
    const guide = await getPromptGuide(env, model);
    const systemPrompt = buildEnhancerSystemPrompt(rawPrompt, {
      model: model.id, mediaType,
      aspectRatio: userParams.aspect_ratio || null,
      resolution: userParams.resolution || (userParams.width && userParams.height ? `${userParams.width}x${userParams.height}` : null),
      duration: userParams.duration || null,
      hasAudio: model.group_of === 'audio' || /audio/.test(mediaType) || (mediaType === 'video' && /seedance|wan|audio/.test(model.id)),
      guideBlock: guide && guide.block,
    });
    const userPrompt = `Raw prompt: """${rawPrompt}"""`;
    const origin = env.HF_PROXY_BASE_URL || new URL(request.url).origin;

    if (wantsJson) {
      const r = await callLLM(env, { systemPrompt, userPrompt, stream: false, origin });
      if (!r.ok) return json({ error: 'All LLM providers failed', message: r.error, providersTried: r.tried || [], modelId: model.id }, 502);
      const persisted = await persistEnhancement(env, {
        rawPrompt, content: r.content, model, providerUsed: r.providerUsed, actualModel: r.actualModel,
        params: userParams, kind: isOptimize ? 'optimized' : 'enhanced', guideKey: guide && guide.guideKey,
      });
      return json({
        optimized_prompt: r.content, enhanced: r.content,
        providerUsed: r.providerUsed, modelUsed: r.modelUsed, actualModel: r.actualModel,
        history_id: persisted.historyId, ...(persisted.rejected ? { refinement_rejected: persisted.rejected } : {}),
      });
    }

    // Streaming path: one callLLM, one response. Nothing is sent to the browser
    // until a provider has produced content, so the fallback chain still works.
    let r;
    try {
      r = await callLLM(env, { systemPrompt, userPrompt, stream: true, origin });
    } catch (e) {
      return json({ error: 'All LLM providers failed', message: String((e && e.message) || e), providersTried: [], modelId: model.id }, 502);
    }
    if (!r.ok) return json({ error: 'All LLM providers failed', message: r.error, providersTried: r.tried || [], modelId: model.id }, 502);

    const encoder = new TextEncoder();
    const reader = r.stream.getReader();
    let abandoned = false;
    const stream = new ReadableStream({
      async start(controller) {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            controller.enqueue(value);
          }
          const final = await r.result;
          // A client that hung up mid-stream must not leave half a prompt in history.
          if (abandoned) return;
          const reject = enhancementRejectReason(final.content, rawPrompt);
          if (final.content && !reject) {
            const persisted = await persistEnhancement(env, {
              rawPrompt, content: final.content, model, providerUsed: r.providerUsed, actualModel: final.actualModel,
              params: userParams, guideKey: guide && guide.guideKey,
            });
            if (persisted.historyId) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ history_id: persisted.historyId })}\n\n`));
          } else if (reject) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({ history_id: null, refinement_rejected: reject })}\n\n`));
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        } catch (e) {
          try { controller.error(e); } catch { /* already closed */ }
        }
      },
      // Without this a closed tab leaves the upstream LLM streaming to nobody.
      async cancel(reason) {
        abandoned = true;
        try { await reader.cancel(reason); } catch { /* already gone */ }
      },
    });
    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        // An SSE answer is per-request state: never cached, never CORS-wildcarded
        // (src/index.js applies the same-origin policy to every response).
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Provider-Used': r.providerUsed,
        'X-Model-Used': r.modelUsed,
      },
    });
  }

  // ─── GET /api/prompts ───
  if (path === '/api/prompts' && request.method === 'GET') {
    const kind = url.searchParams.get('kind') || 'enhanced';
    const limit = intParam(url.searchParams.get('limit'), 50, 1, 200);
    try {
      const { results } = await env.DB.prepare(
        'SELECT id, kind, raw_prompt AS prompt, enhanced_prompt AS enhanced, target_model AS model_id, params_json, llm_provider, llm_model, created_at FROM enhancements WHERE kind = ? ORDER BY created_at DESC LIMIT ?'
      ).bind(kind, limit).all();
      return json({ prompts: results || [], total: results ? results.length : 0 });
    } catch {
      return json({ prompts: [], total: 0 });
    }
  }

  // ─── GET/PUT /api/llm-config ───
  if (path === '/api/llm-config') {
    if (request.method === 'GET') {
      const cfg = await getLLMConfig(env);
      return json({ config: redactLLMConfig(cfg) });
    }
    if (request.method === 'PUT') {
      const body = await readJson(request);
      if (!body) return json({ error: 'Invalid JSON' }, 400);
      const incoming = body.config;
      if (!incoming || !Array.isArray(incoming.providers) || !incoming.providers.length) {
        return json({ error: 'config.providers must be a non-empty array' }, 400);
      }
      const saved = await saveLLMConfig(env, incoming);
      if (saved.errors && saved.errors.length) return json({ error: 'Invalid LLM provider configuration', details: saved.errors }, 400);
      if (!saved.providers.length) return json({ error: 'At least one provider with a model is required' }, 400);
      return json({ ok: true, config: saved });
    }
  }

  // ─── POST /api/llm-config/test ─── one cheap round trip, nothing persisted
  if (path === '/api/llm-config/test' && request.method === 'POST') {
    const body = await readJson(request);
    if (!body) return json({ error: 'Invalid JSON' }, 400);
    const cfg = await getLLMConfig(env);
    const provider = resolveTestProvider(body, cfg);
    if (!provider) return json({ error: 'provider (object) or a valid index is required' }, 400);
    const result = await testLlmProvider(env, provider, { prompt: body.prompt });
    return json(result, result.ok ? 200 : 502);
  }

  // ─── GET /api/guides ───
  if (path === '/api/guides' && request.method === 'GET') {
    const family = url.searchParams.get('family');
    const modality = url.searchParams.get('modality');
    const model = url.searchParams.get('model');
    if (model) {
      const mod = modality === 'video' ? 'video' : modality === 'image' ? 'image' : null;
      const key = resolveGuideKey(model, family || '', mod);
      if (!key) return json({ guide: null, reason: 'no guide for model' });
      const row = await env.DB.prepare('SELECT * FROM prompt_guides WHERE guide_key = ?').bind(`${mod || 'image'}/${key}`).first();
      return json(row ? { guide: row } : { guide: null, reason: 'no guide for this model in modality ' + (mod || 'image'), resolved_key: `${mod || 'image'}/${key}` });
    }
    const conds = [], vals = [];
    if (family) { conds.push('model_family = ?'); vals.push(family); }
    if (modality) { conds.push('modality = ?'); vals.push(modality); }
    try {
      const { results } = await env.DB.prepare(
        `SELECT guide_key, group_id, model_family, model_label, version_label, tab_index, modality, title, pairs, summary_md
         FROM prompt_guides ${conds.length ? 'WHERE ' + conds.join(' AND ') : ''} ORDER BY group_id, model_family, tab_index`
      ).bind(...vals).all();
      return json({ guides: results || [], total: results ? results.length : 0 });
    } catch (e) { return json({ error: e.message }, 500); }
  }

  return null;
}
