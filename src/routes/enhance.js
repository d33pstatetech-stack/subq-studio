/**
 * Enhancer routes.
 *
 *   POST /api/enhance    {rawPrompt, provider, modelId, params, modality, stream?}
 *   POST /api/optimize   alias with the {prompt, target_model, parameters} contract
 *   GET  /api/prompts    ?kind=&limit=  saved enhancements
 *   GET  /api/llm-config
 *   PUT  /api/llm-config {config:{providers:[...]}}
 *
 * Streaming contract (unchanged from the apps, so clients port cleanly):
 *   SSE chunks with OpenAI shape `data: {"choices":[{"delta":{"content":"…"}}]}`,
 *   a final `data: {"history_id":N}` event, then `data: [DONE]`.
 *   Headers X-Provider-Used / X-Model-Used carry provenance.
 */
import { json, readJson, intParam } from '../lib/http.js';
import {
  callLLM, buildEnhancerSystemPrompt, persistEnhancement,
  getLLMConfig, redactLLMConfig, saveLLMConfig, resolveProviderApiKey,
  createAccumulator, accumulateDelta, enhancementRejectReason,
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

    const model = await env.DB.prepare('SELECT * FROM models WHERE id = ?' + (providerName ? ' AND provider = ?' : '') + ' LIMIT 1')
      .bind(...(providerName ? [modelId, providerName] : [modelId])).first();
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

    // Streaming path: callLLM streams upstream SSE; we forward a normalised
    // SSE stream and persist the final text when it ends.
    const cfg = await getLLMConfig(env);
    let lastErr = null; const tried = [];
    for (const p of cfg.providers) {
      const baseUrl = String(p.baseUrl || '').replace(/\/$/, '');
      const apiKey = resolveProviderApiKey(p, env);
      if (!apiKey) { lastErr = 'Missing API key'; tried.push(`${p.model} @ ${baseUrl} → Missing API key`); continue; }
      try {
        // 15s connect timeout, matching the old per-app behaviour: a dead host
        // must fail visibly instead of leaving the composer streaming forever.
        const connectCtrl = new AbortController();
        const connectTo = setTimeout(() => connectCtrl.abort(), 15000);
        let upstream;
        try {
          upstream = await fetch(`${baseUrl}/chat/completions`, {
            method: 'POST',
            signal: connectCtrl.signal,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}`, ...(origin ? { 'HTTP-Referer': origin } : {}), 'X-Title': 'subq-studio' },
            body: JSON.stringify({ model: p.model, stream: true, messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: userPrompt }] }),
          });
        } finally {
          clearTimeout(connectTo);
        }
        if (!upstream.ok) {
          const txt = await upstream.text().catch(() => '');
          let j = null; try { j = JSON.parse(txt); } catch { j = null; }
          lastErr = (j && (j.error?.message || j.error)) || txt || `HTTP ${upstream.status}`;
          tried.push(`${p.model} @ ${baseUrl} → ${String(lastErr).slice(0, 200)}`);
          continue;
        }
        const acc = createAccumulator();
        let actualModel = p.model;
        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        const stream = new ReadableStream({
          async start(controller) {
            const reader = upstream.body.getReader();
            let buffer = '';
            try {
              for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                controller.enqueue(value); // forward raw chunk immediately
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
                  } catch { /* partial */ }
                }
              }
              const reject = enhancementRejectReason(acc.content, rawPrompt);
              if (acc.content && !reject) {
                const persisted = await persistEnhancement(env, {
                  rawPrompt, content: acc.content, model, providerUsed: baseUrl, actualModel,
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
        });
        return new Response(stream, {
          headers: {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache', Connection: 'keep-alive',
            'X-Provider-Used': baseUrl, 'X-Model-Used': p.model,
            'Access-Control-Allow-Origin': '*',
          },
        });
      } catch (e) {
        lastErr = e.message;
        tried.push(`${p.model} @ ${baseUrl} → ${e.message}`);
      }
    }
    return json({ error: 'All LLM providers failed', message: String(lastErr || 'unknown'), providersTried: tried, modelId: model.id }, 502);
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
      if (!saved.providers.length) return json({ error: 'At least one provider with a model is required' }, 400);
      return json({ ok: true, config: saved });
    }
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
