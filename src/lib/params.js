/**
 * Build and validate the upstream request body from the user's params, using
 * the model's stored schema for type coercion and pre-submission validation.
 * One implementation for all three providers.
 */

const MEDIA_NAME = /image|mask|video|audio|media|file/;
const NOT_MEDIA_SUFFIX = /(size|sizes|count|seed|flag|scale|strength|steps|duration|fps|width|height|ratio|prompt|text|style|model|models|format|type|mode|quality|version|multiplier|percent|threshold|index|order|color|colors|background|negative|scheduler|provider|token|key|enable|disable|upscaler|enhancer|interpolation|denoise|guidance|cfg)$/;

/** Stable JSON serialization for deep uniqueness checks (uniqueItems). */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',') + '}';
}

/** Match persisted string-valued selections without confusing typed choices. */
export function optionIndex(options, value) {
  if (!Array.isArray(options) || !options.length) return -1;
  const exact = options.findIndex((option) => Object.is(option, value));
  if (exact !== -1 || typeof value !== 'string' || value === '') return exact;
  return options.findIndex((option) => option !== null && String(option) === value);
}

function isAbsent(value, spec) {
  const nullable = !!(spec && (spec.nullable || (Array.isArray(spec.options) && spec.options.includes(null))));
  const allowsEmptyString = !!(spec && Array.isArray(spec.options) && spec.options.includes(''));
  return value === undefined
    || (value === null && !nullable)
    || (value === '' && !allowsEmptyString);
}

function isLoraParam(name, spec) {
  const n = String(name || '').toLowerCase();
  const t = String(spec?.type || '').toLowerCase();
  if (t === 'number' || t === 'integer' || t === 'boolean' || spec?.options?.length) return false;
  if (n === 'extra_lora' || n === 'extra_lora_weights' || /(^|_)replicate_weights$/.test(n)) return true;
  if (/lora_weights|_lora_url$/.test(n)) return true;
  if (/scale|strength|weight|multiplier/.test(n)) return false;
  if (/lora|loras|adapter/.test(n)) return true;
  if (t === 'array') {
    const items = JSON.stringify(spec?.items ?? {});
    if (/\$ref/i.test(items) && /lora/i.test(items)) return true;
  }
  return false;
}

function isMediaParam(name, spec) {
  if (!spec || typeof spec !== 'object') return false;
  const n = String(name || '').toLowerCase();
  const t = String(spec.type || '').toLowerCase();
  if (t === 'boolean' || t === 'number' || t === 'integer' || spec.options?.length) return false;
  if (t === 'array' && spec.items?.type && spec.items.type !== 'string') return false;
  if (!MEDIA_NAME.test(n)) return false;
  const uriish = spec.format === 'uri' || spec.format === 'url' || t === 'array' || t === 'string' || !t;
  if (!uriish) return false;
  return !NOT_MEDIA_SUFFIX.test(n);
}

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
    if (el && typeof el === 'object') {
      let scale = 1;
      if (el.scale !== undefined && el.scale !== null && el.scale !== '') {
        if (typeof el.scale === 'number') scale = el.scale;
        else if (typeof el.scale === 'string' && el.scale.trim() !== '' && Number.isFinite(Number(el.scale))) scale = Number(el.scale);
        else scale = el.scale;
      }
      return { path: fix(el.path || el.url || ''), scale };
    }
    return { path: fix(el), scale: 1 };
  }).filter((o) => o.path);
}

function uriError(value, media) {
  try {
    const { protocol, hostname, pathname } = new URL(value);
    if (protocol === 'r2:') return 'Resolve storage references to an HTTP(S) or data URL before generating.';
    if (!media) return null;
    if (/^https?:\/\//i.test(value) && (protocol === 'https:' || protocol === 'http:') && hostname) return null;
    if (protocol === 'data:' && pathname.includes(',')) return null;
  } catch { /* fall through */ }
  return media ? 'Use an HTTP(S) or data URL.' : 'Enter a valid URL.';
}

function testPattern(pattern, value) {
  try { return new RegExp(pattern, 'u').test(value); } catch {
    try { return new RegExp(pattern).test(value); } catch { return true; }
  }
}

/** Validate an already-coerced value against a normalized ParamSpec node. */
export function validateValue(value, spec, { media = false } = {}) {
  if (!spec || typeof spec !== 'object') return null;
  if (isAbsent(value, spec)) return spec.required ? 'This parameter is required.' : null;
  if (value === null && (spec.nullable || (Array.isArray(spec.options) && spec.options.includes(null)))) return null;

  const unionKey = Array.isArray(spec.anyOf) && spec.anyOf.length ? 'anyOf'
    : Array.isArray(spec.oneOf) && spec.oneOf.length ? 'oneOf'
    : null;
  if (unionKey) {
    const branches = spec[unionKey];
    const branchErrors = branches.map((branch) => validateValue(value, branch, { media }));
    const passCount = branchErrors.filter((err) => err === null).length;
    if (unionKey === 'anyOf' && passCount === 0) {
      return branchErrors[0] || 'Value does not match any allowed schema.';
    }
    if (unionKey === 'oneOf' && passCount !== 1) {
      return passCount === 0
        ? (branchErrors[0] || 'Value does not match any allowed schema.')
        : 'Value matches multiple mutually exclusive schemas.';
    }
  }

  if (Array.isArray(spec.options) && spec.options.length && optionIndex(spec.options, value) === -1) {
    return 'Choose one of the available options.';
  }

  const t = String(spec.type || '').toLowerCase();
  if (t === 'number' || t === 'integer') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'Enter a number.';
    if ((t === 'integer' || spec.integer === true) && !Number.isInteger(value)) return 'Enter a whole number.';
    if (typeof spec.exclusiveMinimum === 'number' && value <= spec.exclusiveMinimum) {
      return `Enter a number greater than ${spec.exclusiveMinimum}.`;
    }
    if (typeof spec.min === 'number') {
      if (spec.exclusiveMinimum === true ? value <= spec.min : value < spec.min) {
        return `Enter a number ${spec.exclusiveMinimum === true ? 'greater than' : 'at least'} ${spec.min}.`;
      }
    }
    if (typeof spec.exclusiveMaximum === 'number' && value >= spec.exclusiveMaximum) {
      return `Enter a number less than ${spec.exclusiveMaximum}.`;
    }
    if (typeof spec.max === 'number') {
      if (spec.exclusiveMaximum === true ? value >= spec.max : value > spec.max) {
        return `Enter a number ${spec.exclusiveMaximum === true ? 'less than' : 'at most'} ${spec.max}.`;
      }
    }
    const unit = spec.multipleOf ?? spec.step;
    if (typeof unit === 'number' && Number.isFinite(unit) && unit > 0) {
      const origin = spec.multipleOf == null ? (typeof spec.min === 'number' ? spec.min : 0) : 0;
      const ratio = (value - origin) / unit;
      const eps = Math.max(1e-8, Math.abs(ratio) * 1e-12);
      if (Math.abs(ratio - Math.round(ratio)) > eps) {
        return spec.multipleOf != null
          ? `Enter a multiple of ${unit}.`
          : `Use increments of ${unit}${spec.min != null ? ` from ${spec.min}` : ''}.`;
      }
    }
    return null;
  }

  if (t === 'boolean') {
    if (typeof value !== 'boolean') return 'Choose on or off.';
    return null;
  }

  if (t === 'array') {
    if (!Array.isArray(value)) return 'Enter a JSON list, such as ["value"].';
    const min = spec.minItems ?? (spec.required ? 1 : 0);
    if (value.length < min) return `Add at least ${min} ${min === 1 ? 'entry' : 'entries'}.`;
    if (spec.maxItems != null && value.length > spec.maxItems) return `Use at most ${spec.maxItems} entries.`;
    if (spec.uniqueItems && new Set(value.map(stableStringify)).size < value.length) return 'Remove duplicate entries.';
    if (spec.items || media) {
      const baseItem = spec.items || { type: 'string' };
      const itemNullable = !!(baseItem.nullable || (Array.isArray(baseItem.options) && baseItem.options.includes(null)));
      const itemSpec = itemNullable ? baseItem : { ...baseItem, required: true };
      for (const [i, item] of value.entries()) {
        const error = validateValue(item, itemSpec, { media });
        if (error) return `Entry ${i + 1}: ${error}`;
      }
    }
    return null;
  }

  if (t === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return 'Enter a JSON object, such as {"key": "value"}.';
    }
    for (const [key, propSpec] of Object.entries(spec.properties || {})) {
      const error = validateValue(Object.hasOwn(value, key) ? value[key] : undefined, propSpec);
      if (error) return `${key}: ${error}`;
    }
    for (const [key, propVal] of Object.entries(value)) {
      if (Object.hasOwn(spec.properties || {}, key)) continue;
      if (spec.additionalProperties === false) return `Remove the unsupported property ${key}.`;
      if (spec.additionalProperties && typeof spec.additionalProperties === 'object') {
        const error = validateValue(propVal, spec.additionalProperties);
        if (error) return `${key}: ${error}`;
      }
    }
    return null;
  }

  if (t === 'string') {
    if (typeof value !== 'string') return 'Enter text.';
    if (spec.required && !value.trim() && !(Array.isArray(spec.options) && spec.options.includes(value))) {
      return 'This parameter is required.';
    }
    const len = [...value].length;
    if (spec.minLength != null && len < spec.minLength) return `Enter at least ${spec.minLength} characters.`;
    if (spec.maxLength != null && len > spec.maxLength) return `Enter at most ${spec.maxLength} characters.`;
    if (spec.pattern && !testPattern(spec.pattern, value)) return `Match the required pattern: ${spec.pattern}`;
    if (spec.format === 'uri' || spec.format === 'url') return uriError(value, media);
    if (media && /^r2:/i.test(value)) return 'Resolve storage references to an HTTP(S) or data URL before generating.';
    return null;
  }

  return null;
}

function coerceValue(value, spec, { allowStringWrap = true } = {}) {
  if (!spec || typeof spec !== 'object') return value;
  if (value === null && (spec.nullable || (Array.isArray(spec.options) && spec.options.includes(null)))) return null;

  const unionKey = Array.isArray(spec.anyOf) && spec.anyOf.length ? 'anyOf'
    : Array.isArray(spec.oneOf) && spec.oneOf.length ? 'oneOf'
    : null;
  if (unionKey) {
    const branches = spec[unionKey];
    // Prefer an exact already-typed match before attempting string coercion.
    for (const branch of branches) {
      if (validateValue(value, branch) === null) return value;
    }
    for (const branch of branches) {
      const candidate = coerceValue(value, branch, { allowStringWrap: false });
      if (validateValue(candidate, branch) === null) return candidate;
    }
    return value;
  }

  if (Array.isArray(spec.options) && spec.options.length) {
    const idx = optionIndex(spec.options, value);
    if (idx >= 0) return spec.options[idx];
    return value;
  }

  const t = String(spec.type || '').toLowerCase();
  if (t === 'number' || t === 'integer') {
    if (typeof value === 'number') return value;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed !== '') {
        const n = Number(trimmed);
        if (Number.isFinite(n)) return n;
      }
    }
    return value;
  }

  if (t === 'boolean') {
    if (typeof value === 'boolean') return value;
    if (value === 'true' || value === '1' || value === 1) return true;
    if (value === 'false' || value === '0' || value === 0) return false;
    return value;
  }

  if (t === 'array') {
    let arr = value;
    if (typeof arr === 'string') {
      const trimmed = arr.trim();
      if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
        try { arr = JSON.parse(trimmed); } catch { return value; }
      } else if (allowStringWrap) {
        arr = [arr];
      }
    }
    if (!Array.isArray(arr)) return arr;
    return spec.items ? arr.map((item) => coerceValue(item, spec.items, { allowStringWrap: false })) : arr;
  }

  if (t === 'object') {
    let obj = value;
    if (typeof obj === 'string') {
      const trimmed = obj.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try { obj = JSON.parse(trimmed); } catch { return value; }
      }
    }
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      const hasChildSpecs = !!(spec.properties || (spec.additionalProperties && typeof spec.additionalProperties === 'object'));
      if (!hasChildSpecs) return obj;
      const out = {};
      for (const [key, propVal] of Object.entries(obj)) {
        const childSpec = spec.properties?.[key]
          ?? (spec.additionalProperties && typeof spec.additionalProperties === 'object' ? spec.additionalProperties : null);
        out[key] = childSpec ? coerceValue(propVal, childSpec, { allowStringWrap: false }) : propVal;
      }
      return out;
    }
    return obj;
  }

  return value;
}

const NUMERIC_FALLBACK = ['width', 'height', 'num_images', 'stylize', 'chaos', 'weird', 'seed'];

/**
 * @param {Record<string, unknown>} params  user values
 * @param {Record<string, any>|null} schema  model_params.schema_json
 */
export function buildApiBody(params, schema) {
  const body = {};
  for (const [k, v] of Object.entries(params || {})) {
    const spec = schema && Object.hasOwn(schema, k) ? schema[k] : null;
    if (isAbsent(v, spec)) continue;
    if (Array.isArray(v) && v.length === 0 && !(spec?.required && spec.minItems === 0)) continue;

    if ((k === 'lora_list' || k === 'loras') && (!spec || spec.type === 'array')) {
      // Preserve syntactically broken JSON strings so pre-submission validation
      // rejects them instead of turning them into a bogus path entry.
      if (spec && typeof v === 'string' && /^[\[{]/.test(v.trim())) {
        try { JSON.parse(v.trim()); } catch { body[k] = v; continue; }
      }
      const norm = normalizeLoraItems(v);
      if (norm.length) body[k] = spec?.items?.type === 'string' ? norm.map((item) => item.path) : norm;
      continue;
    }

    if (spec) {
      body[k] = coerceValue(v, spec, { allowStringWrap: true });
      continue;
    }

    if (NUMERIC_FALLBACK.includes(k)) {
      const n = parseInt(v, 10);
      if (!Number.isNaN(n)) { body[k] = n; continue; }
    }
    if (k === 'duration' && typeof v === 'string') {
      const n = parseInt(v, 10);
      if (!Number.isNaN(n)) { body[k] = n; continue; }
    }
    if (k === 'images_list' && !Array.isArray(v)) { body[k] = [v]; continue; }
    body[k] = v;
  }
  return body;
}

/**
 * Validate a coerced request input object against the model's normalized schema.
 * Returns a `{ [paramName]: message }` map (empty when valid).
 */
export function validateParams(input, schema) {
  if (!schema || typeof schema !== 'object') return {};
  const src = input && typeof input === 'object' ? input : {};
  const errors = {};
  for (const [name, spec] of Object.entries(schema)) {
    if (!spec || typeof spec !== 'object') continue;
    const value = Object.hasOwn(src, name) ? src[name] : undefined;
    const media = isMediaParam(name, spec) && !isLoraParam(name, spec) && !spec.options?.length;
    const error = validateValue(value, spec, { media });
    if (error) errors[name] = error;
  }
  return errors;
}

/** Merge the prompt into the body under the key the model's schema names. */
export function withPrompt(body, prompt) {
  const p = String(prompt || '').trim();
  if (!p) return body;
  return { ...body, prompt: p };
}

/**
 * Media inputs a model's schema declares, as [{name, kind}].
 *
 * This is the server's capability view (which parameter a pipeline stage can
 * fill with the previous stage's output), deliberately separate from the
 * client's widget classification in ParamForm.tsx: one answers "can this model
 * accept an image?", the other "which control should render it?". They overlap
 * but neither is a copy of the other.
 */
export function mediaInputParams(schema) {
  const out = [];
  for (const [name, spec] of Object.entries(schema || {})) {
    if (!isMediaParam(name, spec)) continue;
    const n = name.toLowerCase();
    const kind = /video/.test(n) ? 'video' : /audio/.test(n) ? 'audio' : /image|mask/.test(n) ? 'image' : 'file';
    out.push({ name, kind });
  }
  return out;
}
