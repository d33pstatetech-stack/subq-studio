/**
 * Build the upstream request body from the user's params, using the model's
 * stored schema for type coercion. One implementation for all three providers
 * (the apps each carried a near-identical copy).
 */

/** Normalize any lora_list/loras value into [{path, scale}]. */
export function normalizeLoraItems(v) {
  const fix = (u) => {
    let s = String(u ?? '').trim();
    // huggingface.co/owner/... without a scheme is rejected upstream.
    if (/^huggingface\.co\//i.test(s)) s = 'https://' + s;
    return s;
  };
  const asArray = (x) => {
    if (Array.isArray(x)) return x;
    if (typeof x === 'string') {
      const t = x.trim();
      if (/^[\[{]/.test(t)) {
        try {
          const j = JSON.parse(t);
          if (Array.isArray(j)) return j;
          if (j && typeof j === 'object') return [j];
        } catch { /* plain text */ }
      }
      return t.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    }
    return [x];
  };
  return asArray(v).map((el) => {
    if (el && typeof el === 'object') return { path: fix(el.path || el.url || ''), scale: typeof el.scale === 'number' ? el.scale : 1 };
    return { path: fix(el), scale: 1 };
  }).filter((o) => o.path);
}

const NUMERIC_FALLBACK = ['width', 'height', 'num_images', 'stylize', 'chaos', 'weird', 'seed'];

/**
 * @param {Record<string, unknown>} params  user values
 * @param {Record<string, any>|null} schema  model_params.schema_json
 */
export function buildApiBody(params, schema) {
  const body = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    if (k === 'lora_list' || k === 'loras') {
      const norm = normalizeLoraItems(v);
      if (norm.length) body[k] = norm;
      continue;
    }
    const spec = schema ? schema[k] : null;
    if (spec) {
      if (spec.type === 'number') {
        const n = typeof v === 'string' ? Number(v) : v;
        if (!Number.isNaN(n)) body[k] = n;
        continue;
      }
      if (spec.type === 'boolean') {
        body[k] = v === true || v === 'true' || v === 1 || v === '1';
        continue;
      }
      if (spec.type === 'array' && !Array.isArray(v)) { body[k] = [v]; continue; }
    } else {
      if (NUMERIC_FALLBACK.includes(k)) {
        const n = parseInt(v, 10);
        if (!Number.isNaN(n)) { body[k] = n; continue; }
      }
      if (k === 'duration' && typeof v === 'string') {
        const n = parseInt(v, 10);
        if (!Number.isNaN(n)) { body[k] = n; continue; }
      }
      if (k === 'images_list' && !Array.isArray(v)) { body[k] = [v]; continue; }
    }
    body[k] = v;
  }
  return body;
}

/** Merge the prompt into the body under the key the model's schema names. */
export function withPrompt(body, prompt) {
  const p = String(prompt || '').trim();
  if (!p) return body;
  return { ...body, prompt: p };
}
