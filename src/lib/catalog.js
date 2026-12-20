/**
 * Catalog sync: fetch a provider's live model list and rebuild its rows in
 * the shared `models` + `model_params` tables.
 *
 * Each provider returns a different shape; the normalisation below produces
 * one row shape:
 *   { id, name, description, category, family, group_of, cost, cost_currency,
 *     dynamic_pricing, endpoint, estimate_endpoint, playground_url,
 *     llms_txt_url, version_id, run_count, is_official, schema, defaults }
 */
import { bg, json } from './http.js';
import { validateParams } from './params.js';

// ─────────────────────────── shared classification ───────────────────────────
const STRIP_SUFFIXES = [
  '-text-to-image', '-text-to-video', '-image-to-video', '-image-to-image',
  '-text-to-3d', '-text-to-audio', '-reference-to-video', '-reference-to-image',
  '-t2i', '-t2v', '-i2v', '-i2i', '-t2a', '-image', '-video', '-audio',
];

export function inferGroupOf(category) {
  if (!category) return null;
  const c = String(category).toLowerCase();
  // Classify by output, not by the media consumed (e.g. image-to-3d).
  const output = c.trim().split(/[\s_-]+to[\s_-]+/).at(-1);
  if (output.includes('3d')) return '3d';
  if (output.includes('video')) return 'video';
  if (output.includes('image')) return 'image';
  if (/audio|music|speech|sound|voice/.test(output)) return 'audio';
  if (/text|llm/.test(output)) return 'text';
  return 'other';
}

const TASK_CATEGORIES = {
  'text-to-image': 'Text to Image', 'image-to-image': 'Image to Image', 'reference-to-image': 'Reference to Image',
  'text-to-video': 'Text to Video', 'image-to-video': 'Image to Video', 'video-to-video': 'Video to Video',
  'reference-to-video': 'Reference to Video', 'audio-to-video': 'Audio to Video',
  'text-to-audio': 'Text to Audio', 'video-to-audio': 'Video to Audio', 'audio-to-audio': 'Audio to Audio',
  'text-to-speech': 'Text to Speech', 'speech-to-text': 'Speech to Text', 'speech-to-speech': 'Speech to Speech',
  'text-to-3d': 'Text to 3D', 'image-to-3d': 'Image to 3D', 'image-to-text': 'Image to Text',
  'video-to-text': 'Video to Text', 'text-to-text': 'Text to Text',
};
const taskCategory = (value) => TASK_CATEGORIES[String(value || '').trim().toLowerCase().replace(/[\s_]+/g, '-')];

function namedTask(id) {
  for (const [task, category] of Object.entries(TASK_CATEGORIES)) {
    if (new RegExp(`(^|[/_-])${task}(?=$|[/_-])`, 'i').test(id)) return category;
  }
  const short = String(id).match(/(?:^|[/_-])(i2v|t2v|i2i|t2i)(?=$|[/_-])/i)?.[1].toLowerCase();
  return { i2v: 'Image to Video', t2v: 'Text to Video', i2i: 'Image to Image', t2i: 'Text to Image' }[short] || null;
}

const TAG_TO_CATEGORY = {
  'Image: Text-to-Image': 'Text to Image',
  'Image: Edit & Reference': 'Image to Image',
  'Image: Enhance': 'Image to Image',
  'Video: Text-to-Video': 'Text to Video',
  'Video: Image-to-Video': 'Image to Video',
  'Video: Edit & Effects': 'Video to Video',
  'Video: Lipsync': 'Audio to Video',
  'Video: Avatars': 'Audio to Video',
  'Video: Storyboard': 'Text to Video',
  Audio: 'Text to Audio',
  '3D Generation': 'Text to 3D',
  'LLM / Multimodal': 'Text to Text',
  API: 'Other',
  Utilities: 'Other',
  'Creative Agent': 'Other',
  Account: 'Other',
  Other: 'Other',
};

// ─────────────────────────── shared schema normalisation ───────────────────────────
const MAX_SCHEMA_DEPTH = 8;
const PRIMITIVE_TYPES = new Set(['string', 'integer', 'number', 'boolean', 'array', 'object']);
const CONSTRAINT_KEYS = [
  'type', 'enum', 'const', 'format', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'multipleOf', 'step', 'minLength', 'maxLength', 'pattern', 'minItems', 'maxItems', 'uniqueItems',
  'items', 'properties', 'required', 'additionalProperties', 'anyOf', 'oneOf', 'allOf',
];

function isPrimitiveOption(v) {
  return v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
}

function dedupeOptions(list) {
  const out = [];
  for (const v of list) {
    if (!isPrimitiveOption(v)) continue;
    if (!out.some((existing) => Object.is(existing, v))) out.push(v);
  }
  return out;
}

function inferTypeFromValues(values) {
  const nonNull = values.filter((v) => v !== null);
  if (!nonNull.length) return 'string';
  const kinds = new Set(nonNull.map((v) => {
    if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
    return typeof v;
  }));
  if (kinds.size === 1) return [...kinds][0];
  if (kinds.size === 2 && kinds.has('integer') && kinds.has('number')) return 'number';
  return 'any';
}

function mapType(t) {
  const s = String(t || '').toLowerCase();
  if (PRIMITIVE_TYPES.has(s)) return s;
  return s || 'string';
}

function shortRefName(ref) {
  if (typeof ref !== 'string') return '';
  const raw = ref.split('/').pop() || '';
  const unescaped = raw.replace(/~1/g, '/').replace(/~0/g, '~');
  try { return decodeURIComponent(unescaped); } catch { return unescaped; }
}

function resolveJsonPointer(ref, doc) {
  if (!doc || typeof doc !== 'object' || typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  let cur = doc;
  for (const seg of ref.slice(2).split('/')) {
    const unescaped = seg.replace(/~1/g, '/').replace(/~0/g, '~');
    let key = unescaped;
    try { key = decodeURIComponent(unescaped); } catch { /* keep raw segment */ }
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, key)) return null;
    cur = cur[key];
  }
  return cur && typeof cur === 'object' ? cur : null;
}

function resolveRef(ref, ctx) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) return null;
  if (ref.startsWith('#/components/schemas/') && ctx.schemas) {
    const name = shortRefName(ref);
    if (ctx.schemas[name] && typeof ctx.schemas[name] === 'object') return ctx.schemas[name];
  }
  for (const doc of ctx.docs || []) {
    const found = resolveJsonPointer(ref, doc);
    if (found) return found;
  }
  return null;
}

function isNullSchema(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'null') return true;
  if (node.const === null) return true;
  if (Array.isArray(node.enum) && node.enum.length === 1 && node.enum[0] === null) return true;
  return false;
}

function lowerBoundOf(spec) {
  if (typeof spec.exclusiveMinimum === 'number') {
    if (typeof spec.min === 'number' && spec.min > spec.exclusiveMinimum) return { value: spec.min, strict: false };
    return { value: spec.exclusiveMinimum, strict: true };
  }
  if (typeof spec.min === 'number') return { value: spec.min, strict: spec.exclusiveMinimum === true };
  return null;
}

function upperBoundOf(spec) {
  if (typeof spec.exclusiveMaximum === 'number') {
    if (typeof spec.max === 'number' && spec.max < spec.exclusiveMaximum) return { value: spec.max, strict: false };
    return { value: spec.exclusiveMaximum, strict: true };
  }
  if (typeof spec.max === 'number') return { value: spec.max, strict: spec.exclusiveMaximum === true };
  return null;
}

function writeLowerBound(target, bound, preferBool = false) {
  delete target.min;
  delete target.exclusiveMinimum;
  if (!bound) return;
  if (bound.strict) {
    if (preferBool) { target.min = bound.value; target.exclusiveMinimum = true; }
    else target.exclusiveMinimum = bound.value;
  } else {
    target.min = bound.value;
  }
}

function writeUpperBound(target, bound, preferBool = false) {
  delete target.max;
  delete target.exclusiveMaximum;
  if (!bound) return;
  if (bound.strict) {
    if (preferBool) { target.max = bound.value; target.exclusiveMaximum = true; }
    else target.exclusiveMaximum = bound.value;
  } else {
    target.max = bound.value;
  }
}

function mergeTwoAllOf(a, b) {
  const out = { ...a };
  if (!out.type || out.type === 'any') out.type = b.type;
  else if (b.type && b.type !== 'any') {
    if (out.type === 'number' && b.type === 'integer') out.type = 'integer';
    else if (out.type === 'integer' && b.type === 'number') out.type = 'integer';
    else if (out.type !== b.type) out.type = b.type;
  }
  if (a.options && b.options) {
    const inter = a.options.filter((v) => b.options.some((o) => Object.is(o, v)));
    out.options = inter.length ? inter : b.options;
  } else if (b.options) {
    out.options = [...b.options];
  }

  const aLo = lowerBoundOf(a), bLo = lowerBoundOf(b);
  if (aLo && bLo) {
    const tighter = aLo.value > bLo.value ? aLo
      : bLo.value > aLo.value ? bLo
      : { value: aLo.value, strict: aLo.strict || bLo.strict };
    writeLowerBound(out, tighter);
  } else if (bLo) {
    writeLowerBound(out, bLo, b.exclusiveMinimum === true);
  }

  const aHi = upperBoundOf(a), bHi = upperBoundOf(b);
  if (aHi && bHi) {
    const tighter = aHi.value < bHi.value ? aHi
      : bHi.value < aHi.value ? bHi
      : { value: aHi.value, strict: aHi.strict || bHi.strict };
    writeUpperBound(out, tighter);
  } else if (bHi) {
    writeUpperBound(out, bHi, b.exclusiveMaximum === true);
  }

  if (b.multipleOf !== undefined) out.multipleOf = b.multipleOf;
  if (b.step !== undefined) out.step = b.step;
  if (b.integer) out.integer = true;
  if (b.format) out.format = b.format;
  if (b.pattern) out.pattern = b.pattern;
  if (b.minLength !== undefined) out.minLength = a.minLength !== undefined ? Math.max(a.minLength, b.minLength) : b.minLength;
  if (b.maxLength !== undefined) out.maxLength = a.maxLength !== undefined ? Math.min(a.maxLength, b.maxLength) : b.maxLength;
  if (b.minItems !== undefined) out.minItems = a.minItems !== undefined ? Math.max(a.minItems, b.minItems) : b.minItems;
  if (b.maxItems !== undefined) out.maxItems = a.maxItems !== undefined ? Math.min(a.maxItems, b.maxItems) : b.maxItems;
  if (b.uniqueItems) out.uniqueItems = true;
  if (b.items) out.items = a.items ? mergeTwoAllOf(a.items, b.items) : b.items;
  if (b.properties) {
    const props = { ...(a.properties || {}) };
    for (const [k, v] of Object.entries(b.properties)) {
      props[k] = props[k] ? mergeTwoAllOf(props[k], v) : v;
      if (a.properties?.[k]?.required || v.required) props[k] = { ...props[k], required: true };
    }
    out.properties = props;
  }
  if (b.additionalProperties === false || a.additionalProperties === false) out.additionalProperties = false;
  else if (b.additionalProperties && typeof b.additionalProperties === 'object') {
    out.additionalProperties = a.additionalProperties && typeof a.additionalProperties === 'object'
      ? mergeTwoAllOf(a.additionalProperties, b.additionalProperties)
      : b.additionalProperties;
  }
  if (b.$ref && !out.$ref) out.$ref = b.$ref;
  if (b.nullable) out.nullable = true;
  if (b.title) out.title = b.title;
  if (b.description) out.description = b.description;
  if (b.default !== undefined) out.default = b.default;
  if (b.required) out.required = true;
  if (b.anyOf && !out.anyOf) out.anyOf = b.anyOf;
  if (b.oneOf && !out.oneOf) out.oneOf = b.oneOf;
  return out;
}

function isUnconstrainedLeaf(b, baseType) {
  if (b.type !== baseType) return false;
  return !b.options && !b.format && !b.pattern &&
    b.min === undefined && b.max === undefined &&
    b.exclusiveMinimum === undefined && b.exclusiveMaximum === undefined &&
    b.multipleOf === undefined && b.step === undefined &&
    b.minLength === undefined && b.maxLength === undefined &&
    b.minItems === undefined && b.maxItems === undefined &&
    !b.uniqueItems && !b.items && !b.properties &&
    b.additionalProperties === undefined && !b.anyOf && !b.oneOf;
}

function mergeUnionBranches(branches, kind) {
  if (branches.length === 1) return { ...branches[0] };

  // All branches are discrete literal choices (const / enum): flatten into typed options.
  if (branches.every((b) => Array.isArray(b.options) && b.options.length > 0)) {
    const options = dedupeOptions(branches.flatMap((b) => b.options));
    const types = new Set(branches.map((b) => b.type).filter(Boolean));
    let type = 'any';
    if (types.size === 1) type = [...types][0];
    else if (types.size === 2 && types.has('integer') && types.has('number')) type = 'number';
    else type = inferTypeFromValues(options);
    const out = { type, options };
    if (options.includes(null) || branches.some((b) => b.nullable)) out.nullable = true;
    return out;
  }

  // Same-family base type (e.g. string:uri | plain string, or integer:0..100 | const -1):
  // keep ONLY constraints guaranteed to hold across every branch so unions are never over-constrained.
  const types = new Set(branches.map((b) => b.type || 'string'));
  const allNumeric = [...types].every((t) => t === 'integer' || t === 'number');
  if (types.size === 1 || allNumeric) {
    const type = types.size === 1 ? [...types][0] : 'number';
    const out = { type };
    if (branches.some((b) => b.nullable)) out.nullable = true;
    // If any branch is completely unconstrained for this base type (e.g. `uri-string | plain-string`),
    // it subsumes every stricter branch of the same type.
    if (branches.some((b) => isUnconstrainedLeaf(b, type))) return out;

    if (branches.every((b) => b.format && b.format === branches[0].format)) out.format = branches[0].format;
    if (branches.every((b) => b.pattern && b.pattern === branches[0].pattern)) out.pattern = branches[0].pattern;
    if (branches.every((b) => b.multipleOf !== undefined && b.multipleOf === branches[0].multipleOf)) out.multipleOf = branches[0].multipleOf;
    if (branches.every((b) => b.step !== undefined && b.step === branches[0].step)) out.step = branches[0].step;
    if (branches.every((b) => b.uniqueItems === true)) out.uniqueItems = true;
    if (branches.every((b) => b.minLength !== undefined)) out.minLength = Math.min(...branches.map((b) => b.minLength));
    if (branches.every((b) => b.maxLength !== undefined)) out.maxLength = Math.max(...branches.map((b) => b.maxLength));
    if (branches.every((b) => b.minItems !== undefined)) out.minItems = Math.min(...branches.map((b) => b.minItems));
    if (branches.every((b) => b.maxItems !== undefined)) out.maxItems = Math.max(...branches.map((b) => b.maxItems));

    const lowers = branches.map(lowerBoundOf);
    if (lowers.every(Boolean)) {
      const widest = lowers.reduce((acc, cur) => (cur.value < acc.value ? cur : cur.value > acc.value ? acc : { value: acc.value, strict: acc.strict && cur.strict }));
      writeLowerBound(out, widest);
    }
    const uppers = branches.map(upperBoundOf);
    if (uppers.every(Boolean)) {
      const widest = uppers.reduce((acc, cur) => (cur.value > acc.value ? cur : cur.value < acc.value ? acc : { value: acc.value, strict: acc.strict && cur.strict }));
      writeUpperBound(out, widest);
    }
    if (type === 'array' && branches.every((b) => b.items)) {
      out.items = mergeUnionBranches(branches.map((b) => b.items), kind);
    }
    // Preserve exact branch constraints for disjoint same-type unions (e.g. integer 0..100 | const -1).
    out[kind] = branches;
    return out;
  }

  // Heterogeneous multi-type union (e.g. integer | const "auto", or string | array<string>):
  // preserve normalized branch specs so Worker coercion/validation enforces exact membership
  // without falsely rejecting valid non-first-branch values.
  const out = { type: 'any', [kind]: branches };
  if (branches.some((b) => b.nullable)) out.nullable = true;
  return out;
}

function applyOuterMeta(spec, prop, { isConst = false } = {}) {
  if (prop.nullable === true) spec.nullable = true;
  if (typeof prop.title === 'string' && prop.title) spec.title = prop.title;
  if (typeof prop.description === 'string' && prop.description) spec.description = String(prop.description).slice(0, 500);
  if (prop.default !== undefined) {
    if (isConst && !spec.nullable && !Object.is(prop.default, prop.const)) {
      // Upstream declared a single constant value with a contradictory default; align default to const.
      spec.default = prop.const;
    } else if (prop.default === null && spec.options?.length && !spec.options.includes(null) && !spec.required) {
      // Optional nullable enum whose OpenAPI default is null: omit default so enum selection stays valid.
      delete spec.default;
    } else {
      spec.default = prop.default;
    }
  }
  return spec;
}

function normalizeSchemaNode(prop, ctx, depth = 0, seenRefs = new Set(), fallbackType = 'string') {
  if (!prop || typeof prop !== 'object') return { type: fallbackType };
  if (depth > MAX_SCHEMA_DEPTH) return { type: prop.type ? mapType(prop.type) : fallbackType };

  // 1. $ref resolution (including OpenAPI 3.1 sibling keywords alongside $ref).
  if (typeof prop.$ref === 'string') {
    const refName = shortRefName(prop.$ref);
    const hasSiblings = CONSTRAINT_KEYS.some((k) => k in prop);
    if (seenRefs.has(prop.$ref)) {
      return applyOuterMeta({ type: 'object', $ref: refName }, prop);
    }
    const resolved = resolveRef(prop.$ref, ctx);
    let spec;
    if (resolved) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(prop.$ref);
      spec = normalizeSchemaNode(resolved, ctx, depth + 1, nextSeen, fallbackType);
      if (spec.type === 'object' && refName) spec.$ref = refName;
    } else {
      spec = { type: 'object', $ref: refName };
    }
    if (hasSiblings) {
      const { $ref: _ignored, ...rest } = prop;
      const siblingSpec = normalizeSchemaNode(rest, ctx, depth + 1, seenRefs, spec.type || fallbackType);
      spec = mergeTwoAllOf(spec, siblingSpec);
    }
    return applyOuterMeta(spec, prop, { isConst: prop.const !== undefined });
  }

  // 2. allOf composition (common in Replicate Cog/Pydantic $ref enums and schema inheritance).
  if (Array.isArray(prop.allOf) && prop.allOf.length) {
    const parts = prop.allOf.map((sub) => normalizeSchemaNode(sub, ctx, depth + 1, seenRefs, fallbackType));
    let merged = parts.reduce((acc, cur) => mergeTwoAllOf(acc, cur));
    const { allOf: _ignored, ...rest } = prop;
    if (CONSTRAINT_KEYS.some((k) => k in rest)) {
      const siblingSpec = normalizeSchemaNode(rest, ctx, depth + 1, seenRefs, merged.type || fallbackType);
      merged = mergeTwoAllOf(merged, siblingSpec);
    }
    return applyOuterMeta(merged, prop, { isConst: prop.const !== undefined });
  }

  // 3. anyOf / oneOf unions (nullable wrappers, same-type unions, literal unions, multi-type unions).
  const unionKey = Array.isArray(prop.anyOf) && prop.anyOf.length ? 'anyOf'
    : Array.isArray(prop.oneOf) && prop.oneOf.length ? 'oneOf'
    : null;
  if (unionKey) {
    let nullable = prop.nullable === true;
    const flatBranches = [];
    const collect = (list) => {
      for (const b of list) {
        if (!b || typeof b !== 'object') continue;
        if (isNullSchema(b)) { nullable = true; continue; }
        if (Array.isArray(b[unionKey]) && !b.type && !b.$ref && !b.allOf) {
          if (b.nullable === true) nullable = true;
          collect(b[unionKey]);
          continue;
        }
        flatBranches.push(b);
      }
    };
    collect(prop[unionKey]);
    let spec;
    if (!flatBranches.length) {
      spec = { type: 'any', options: [null], nullable: true };
    } else {
      const normalized = flatBranches.map((b) => normalizeSchemaNode(b, ctx, depth + 1, seenRefs, fallbackType));
      spec = mergeUnionBranches(normalized, unionKey);
      if (nullable) spec.nullable = true;
    }
    const { anyOf: _a, oneOf: _o, ...rest } = prop;
    if (CONSTRAINT_KEYS.some((k) => k in rest)) {
      const siblingSpec = normalizeSchemaNode(rest, ctx, depth + 1, seenRefs, spec.type || fallbackType);
      spec = mergeTwoAllOf(spec, siblingSpec);
    }
    return applyOuterMeta(spec, prop, { isConst: prop.const !== undefined });
  }

  // 4. OpenAPI 3.1 / JSON Schema 2020-12 type arrays (e.g. type: ['integer', 'null']).
  let explicitType = prop.type;
  let nullable = prop.nullable === true;
  if (Array.isArray(explicitType)) {
    const nonNullTypes = explicitType.filter((t) => {
      if (String(t).toLowerCase() === 'null') { nullable = true; return false; }
      return true;
    }).map(mapType);
    if (!nonNullTypes.length) {
      return applyOuterMeta({ type: 'any', options: [null], nullable: true }, prop);
    }
    if (nonNullTypes.length === 1) {
      explicitType = nonNullTypes[0];
    } else if (nonNullTypes.every((t) => t === 'integer' || t === 'number')) {
      explicitType = 'number';
    } else {
      const { type: _t, ...rest } = prop;
      const branches = nonNullTypes.map((t) => normalizeSchemaNode({ ...rest, type: t }, ctx, depth + 1, seenRefs, t));
      const spec = mergeUnionBranches(branches, 'anyOf');
      if (nullable) spec.nullable = true;
      return applyOuterMeta(spec, prop, { isConst: prop.const !== undefined });
    }
  }

  // 5. Leaf schema node: type, const/enum, numeric/string/array/object constraints.
  let options;
  if (prop.const !== undefined && isPrimitiveOption(prop.const)) {
    options = [prop.const];
    if (prop.const === null) nullable = true;
  } else if (Array.isArray(prop.enum) && prop.enum.length) {
    if (prop.enum.every(isPrimitiveOption)) {
      options = dedupeOptions(prop.enum);
      if (options.includes(null)) nullable = true;
    }
  }

  let type;
  if (explicitType) {
    type = mapType(explicitType);
  } else if (options && options.length) {
    type = inferTypeFromValues(options);
  } else if (prop.properties || prop.additionalProperties !== undefined) {
    type = 'object';
  } else if (prop.items || prop.minItems !== undefined || prop.maxItems !== undefined || prop.uniqueItems) {
    type = 'array';
  } else if (
    prop.minimum !== undefined || prop.maximum !== undefined ||
    prop.exclusiveMinimum !== undefined || prop.exclusiveMaximum !== undefined ||
    prop.multipleOf !== undefined
  ) {
    type = 'number';
  } else if (prop.minLength !== undefined || prop.maxLength !== undefined || prop.pattern || prop.format) {
    type = 'string';
  } else {
    type = fallbackType;
  }

  const spec = { type };
  if (options && options.length) spec.options = options;
  if (nullable) spec.nullable = true;
  if (typeof prop.format === 'string' && prop.format) spec.format = prop.format;

  // Numeric constraints.
  if (typeof prop.minimum === 'number' && Number.isFinite(prop.minimum)) spec.min = prop.minimum;
  if (typeof prop.maximum === 'number' && Number.isFinite(prop.maximum)) spec.max = prop.maximum;
  if (typeof prop.exclusiveMinimum === 'number' && Number.isFinite(prop.exclusiveMinimum)) {
    spec.exclusiveMinimum = prop.exclusiveMinimum;
  } else if (prop.exclusiveMinimum === true && spec.min !== undefined) {
    spec.exclusiveMinimum = true;
  }
  if (typeof prop.exclusiveMaximum === 'number' && Number.isFinite(prop.exclusiveMaximum)) {
    spec.exclusiveMaximum = prop.exclusiveMaximum;
  } else if (prop.exclusiveMaximum === true && spec.max !== undefined) {
    spec.exclusiveMaximum = true;
  }
  if (typeof prop.multipleOf === 'number' && Number.isFinite(prop.multipleOf) && prop.multipleOf > 0) {
    spec.multipleOf = prop.multipleOf;
  }
  if (typeof prop.step === 'number' && Number.isFinite(prop.step) && prop.step > 0) {
    spec.step = prop.step;
  }

  // String constraints.
  if (typeof prop.minLength === 'number' && Number.isInteger(prop.minLength) && prop.minLength >= 0) spec.minLength = prop.minLength;
  if (typeof prop.maxLength === 'number' && Number.isInteger(prop.maxLength) && prop.maxLength >= 0) spec.maxLength = prop.maxLength;
  if (typeof prop.pattern === 'string' && prop.pattern) spec.pattern = prop.pattern;

  // Array constraints.
  if (typeof prop.minItems === 'number' && Number.isInteger(prop.minItems) && prop.minItems >= 0) spec.minItems = prop.minItems;
  if (typeof prop.maxItems === 'number' && Number.isInteger(prop.maxItems) && prop.maxItems >= 0) spec.maxItems = prop.maxItems;
  if (prop.uniqueItems === true) spec.uniqueItems = true;
  if (prop.items && typeof prop.items === 'object' && !Array.isArray(prop.items)) {
    spec.items = normalizeSchemaNode(prop.items, ctx, depth + 1, seenRefs, 'any');
  }

  // Object constraints.
  const reqSet = new Set(Array.isArray(prop.required) ? prop.required.filter((k) => typeof k === 'string') : []);
  if ((prop.properties && typeof prop.properties === 'object') || reqSet.size) {
    const props = {};
    for (const [k, child] of Object.entries(prop.properties || {})) {
      if (isReadOnlyInput(child, ctx)) { reqSet.delete(k); continue; }
      const childSpec = normalizeSchemaNode(child, ctx, depth + 1, seenRefs, 'string');
      if (reqSet.has(k)) childSpec.required = true;
      props[k] = childSpec;
    }
    for (const k of reqSet) {
      if (!Object.hasOwn(props, k)) props[k] = { type: 'any', required: true };
    }
    if (Object.keys(props).length) spec.properties = props;
  }
  if (prop.additionalProperties === false) {
    spec.additionalProperties = false;
  } else if (prop.additionalProperties && typeof prop.additionalProperties === 'object') {
    spec.additionalProperties = normalizeSchemaNode(prop.additionalProperties, ctx, depth + 1, seenRefs, 'any');
  }

  return applyOuterMeta(spec, prop, { isConst: prop.const !== undefined });
}

function isReadOnlyInput(node, ctx, depth = 0) {
  if (!node || typeof node !== 'object' || depth > MAX_SCHEMA_DEPTH) return false;
  if (node.readOnly === true) return true;
  return (node.$ref && isReadOnlyInput(resolveRef(node.$ref, ctx), ctx, depth + 1)) ||
    (Array.isArray(node.allOf) && node.allOf.some((part) => isReadOnlyInput(part, ctx, depth + 1)));
}

function jsonRequestSchema(requestBody, doc) {
  let body = requestBody;
  for (let depth = 0; body?.$ref && !body.content && depth < MAX_SCHEMA_DEPTH; depth++) {
    body = resolveJsonPointer(body.$ref, doc);
  }
  return body?.content?.['application/json']?.schema ?? null;
}

/** Resolve top-level $ref / allOf on an object request schema and return merged properties + required. */
function mergeRawProperty(prev, cur) {
  if (!prev) return cur;
  if (!cur) return prev;
  return { allOf: [prev, cur] };
}

function flattenObjectSchema(node, ctx, depth = 0, seenRefs = new Set()) {
  if (!node || typeof node !== 'object' || depth > MAX_SCHEMA_DEPTH) {
    return { properties: {}, required: [], orderList: null };
  }
  const properties = {};
  const required = new Set();
  let orderList = Array.isArray(node['x-order-properties']) ? node['x-order-properties'] : null;
  const absorb = (part) => {
    for (const [k, v] of Object.entries(part.properties || {})) {
      properties[k] = mergeRawProperty(properties[k], v);
    }
    for (const r of part.required || []) required.add(r);
    if (!orderList && part.orderList) orderList = part.orderList;
  };
  if (typeof node.$ref === 'string' && !seenRefs.has(node.$ref)) {
    const resolved = resolveRef(node.$ref, ctx);
    if (resolved) {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(node.$ref);
      absorb(flattenObjectSchema(resolved, ctx, depth + 1, nextSeen));
    }
  }
  if (Array.isArray(node.allOf)) {
    for (const sub of node.allOf) {
      absorb(flattenObjectSchema(sub, ctx, depth + 1, seenRefs));
    }
  }
  if (node.properties && typeof node.properties === 'object') {
    for (const [k, v] of Object.entries(node.properties)) {
      properties[k] = mergeRawProperty(properties[k], v);
    }
  }
  if (Array.isArray(node.required)) for (const r of node.required) if (typeof r === 'string') required.add(r);
  return { properties, required: [...required], orderList };
}

function orderedEntries(properties, orderList) {
  const entries = Object.entries(properties || {});
  if (Array.isArray(orderList) && orderList.length) {
    const rank = new Map(orderList.map((k, i) => [k, i]));
    return entries.map((e, i) => [e, rank.has(e[0]) ? rank.get(e[0]) : orderList.length + i])
      .sort((a, b) => a[1] - b[1])
      .map((x) => x[0]);
  }
  const hasXOrder = entries.some(([, p]) => p && typeof p === 'object' && typeof p['x-order'] === 'number' && Number.isFinite(p['x-order']));
  if (hasXOrder) {
    return entries.map((e, i) => [e, typeof e[1]?.['x-order'] === 'number' && Number.isFinite(e[1]['x-order']) ? e[1]['x-order'] : Number.MAX_SAFE_INTEGER, i])
      .sort((a, b) => a[1] - b[1] || a[2] - b[2])
      .map((x) => x[0]);
  }
  return entries;
}

function extractObjectParams(schemaNode, ctx, { skip = [] } = {}) {
  const { properties, required, orderList } = flattenObjectSchema(schemaNode, ctx);
  const reqSet = new Set(required);
  const skipSet = new Set(skip);
  const params = {};
  const defaults = {};
  for (const [name, prop] of orderedEntries(properties, orderList)) {
    if (skipSet.has(name) || isReadOnlyInput(prop, ctx)) continue;
    const spec = normalizeSchemaNode(prop, ctx, 0, new Set(), 'string');
    if (reqSet.has(name)) spec.required = true;
    if (spec.default !== undefined) {
      // A provider example/default can disagree with its input constraints.
      // Leave it unset instead of pre-filling a value that blocks submission.
      if (Object.hasOwn(validateParams({ [name]: spec.default }, { [name]: spec }), name)) delete spec.default;
      else defaults[name] = spec.default;
    }
    params[name] = spec;
  }
  return { params, defaults };
}

// ─────────────────────────── MuAPI ───────────────────────────
function extractMuapiSchema(pathItem, spec) {
  const s = jsonRequestSchema(pathItem?.post?.requestBody, spec);
  if (!s) return null;
  const schemas = (spec && spec.components && spec.components.schemas) || {};
  return extractObjectParams(s, { schemas, docs: [spec] }, { skip: ['webhook_url'] });
}
function buildOpenAPILookup(paths) {
  const lookup = {};
  for (const key of Object.keys(paths)) {
    if (!key.startsWith('/api/v1/') || !paths[key].post) continue;
    const slug = key.replace('/api/v1/', '');
    lookup[slug] = key;
    for (const sfx of STRIP_SUFFIXES) {
      if (slug.endsWith(sfx)) {
        const stripped = slug.slice(0, -sfx.length);
        if (!lookup[stripped]) lookup[stripped] = key;
      }
    }
  }
  return lookup;
}
export function normalizeMuapiCatalog(catalog, spec) {
  const paths = (spec && spec.paths) || {};
  const lookup = buildOpenAPILookup(paths);
  const out = [];
  for (const m of catalog.models || []) {
    const name = m.name;
    if (!name || m.domain === 'sandbox' || m.is_enabled === false || m.is_enabled === 0 || m.is_coming_soon === true) continue;
    const openAPIPath = (paths[m.endpoint]?.post ? m.endpoint : lookup[name]) || null;
    const pathItem = openAPIPath ? paths[openAPIPath] : null;
    const tagCategory = TAG_TO_CATEGORY[pathItem?.post?.tags?.[0]];
    const upstreamGroup = inferGroupOf(m.group_of);
    const category = taskCategory(m.category) || namedTask(name)
      || (tagCategory !== 'Other' ? tagCategory : null)
      || ({ image: 'Image', video: 'Video', audio: 'Audio', text: 'Text', '3d': '3D' }[upstreamGroup]) || 'Other';
    const groupOf = inferGroupOf(category);
    const schemaResult = pathItem ? extractMuapiSchema(pathItem, spec) : null;
    out.push({
      id: name, name,
      description: ((pathItem?.post?.description) || m.description || '').slice(0, 500),
      category, family: m.family || null, group_of: groupOf,
      cost: m.cost || 0, cost_currency: m.cost_currency || 'USD', dynamic_pricing: m.dynamic_pricing ? 1 : 0,
      endpoint: openAPIPath || m.endpoint, estimate_endpoint: m.estimate_endpoint || null,
      playground_url: `https://muapi.ai/playground/${name}`,
      llms_txt_url: `https://muapi.ai/playground/${name}/llms.txt`,
      schema: schemaResult?.params || {}, defaults: schemaResult?.defaults || {},
    });
  }
  return out;
}

// ─────────────────────────── WaveSpeed ───────────────────────────
function wsCategoryFor(type, id) {
  const t = String(type || '').toLowerCase();
  const task = taskCategory(t);
  if (task) return task;
  if (['training', 'content-moderation'].includes(t)) return t === 'training' ? 'Training' : 'Other';
  if (t === 'image') return namedTask(id) || (/edit/i.test(id) ? 'Image to Image' : 'Text to Image');
  if (t === 'video') return namedTask(id) || 'Text to Video';
  if (t === 'audio') return 'Text to Audio';
  if (t === '3d') return 'Text to 3D';
  if (['digital-human', 'motion-control'].includes(t)) return 'Image to Video';
  if (t === 'lyrics-generation') return 'Text to Text';
  if (t === 'upscale-image') return 'Image Upscale';
  if (t === 'upscale-video') return 'Video Upscale';
  const group = inferGroupOf(t);
  if (group !== 'other') return t.split('-').filter(Boolean).map((part) => part === '3d' ? '3D' : part[0].toUpperCase() + part.slice(1)).join(' ');
  return namedTask(id) || 'Other';
}
function wsFamilyFor(id) {
  const parts = String(id || '').split('/');
  if (parts.length < 2) return null;
  // wavespeed-ai/wan-2.2/t2v -> "wan-2.2": the family is the second segment,
  // whatever task segment (t2v/i2v/…) follows it.
  return parts[1] || null;
}
export function normalizeWavespeedCatalog(catalog) {
  const items = Array.isArray(catalog.data) ? catalog.data : [];
  const out = [];
  for (const m of items) {
    const id = m.model_id || '';
    if (!id) continue;
    const category = wsCategoryFor(m.type, id);
    const groupOf = inferGroupOf(category);
    const apiSchemas = (m.api_schema && Array.isArray(m.api_schema.api_schemas)) ? m.api_schema.api_schemas : [];
    const defaultPath = `/api/v3/${id}`;
    const method = (s) => String(s?.method || '').toUpperCase();
    const isRun = (s) => s?.type === 'model_run' && (!method(s) || method(s) === 'POST');
    const hasRequestSchema = (s) => s?.request_schema && typeof s.request_schema === 'object';
    // Do not pair a prediction-status GET path with the model-run POST schema.
    const entry = apiSchemas.find((s) => isRun(s) && hasRequestSchema(s))
      || apiSchemas.find((s) => method(s) === 'POST' && s.api_path === defaultPath && hasRequestSchema(s))
      || apiSchemas.find((s) => !method(s) && s?.api_path === defaultPath && hasRequestSchema(s))
      || apiSchemas.find((s) => isRun(s))
      || apiSchemas.find((s) => !s?.type && !method(s) && hasRequestSchema(s));
    const apiPath = typeof entry?.api_path === 'string' && entry.api_path.startsWith('/api/v3/') ? entry.api_path : defaultPath;
    const reqSchema = entry?.request_schema || null;
    const wsSchemas = reqSchema?.components?.schemas || entry?.components?.schemas || m.api_schema?.components?.schemas || {};
    const { params, defaults } = reqSchema
      ? extractObjectParams(reqSchema, { schemas: wsSchemas, docs: [reqSchema, entry, m.api_schema, m].filter(Boolean) })
      : { params: {}, defaults: {} };
    out.push({
      id, name: m.name || id, description: String(m.description || '').slice(0, 500),
      category, family: wsFamilyFor(id), group_of: groupOf,
      cost: typeof m.base_price === 'number' ? m.base_price : 0, cost_currency: 'USD', dynamic_pricing: 1,
      endpoint: apiPath, estimate_endpoint: null, playground_url: null, llms_txt_url: null,
      schema: params, defaults,
    });
  }
  return out;
}

// ─────────────────────────── Replicate ───────────────────────────
const COLLECTION_GROUP = {
  'text-to-image': 'image', 'sketch-to-image': 'image', 'super-resolution': 'image', 'ai-image-restoration': 'image',
  'remove-backgrounds': 'image', 'image-editing': 'image', 'generate-anime': 'image', 'ai-face-generator': 'image',
  flux: 'image', 'flux-fine-tunes': 'image', 'flux-kontext-fine-tunes': 'image', 'qwen-image-fine-tunes': 'image',
  'text-to-video': 'video', 'image-to-video': 'video', 'video-editing': 'video', 'ai-enhance-videos': 'video', lipsync: 'video', 'wan-video': 'video',
  'text-to-speech': 'audio', 'speech-to-text': 'audio', 'sing-with-voices': 'audio', 'ai-music-generation': 'audio',
  'generate-emoji': 'image', 'face-swap': 'image', 'control-net': 'image', '3d-models': '3d',
  'language-models': 'text',
};
const NAME_RULES = [
  [/^text-to-image$|t2i|text2image|text-to-image/i, 'image'],
  [/image-to-image|i2i|img2img|depth|upscale|upscal|restore|inpaint|outpaint|background-remove|bg-removal|photo-restor|super-resolution/i, 'image'],
  [/flux|sdxl|stable-diffusion|qwen-image|recraft|ideogram|photomaker|flux-kontext|nano-banana|imagen|seedream|hidream|gpt-image|dall|midjourney|krea/i, 'image'],
  [/image-to-video|i2v|text-to-video|t2v|video-to-video|animate|wan-|kling|seedance|hailuo|minimax|luma|veo|ltx|runway|pika|hunyuan|moviepy|stable-video|mochi/i, 'video'],
  [/lipsync|talking-head|avatar/i, 'video'],
  [/text-to-speech|tts|speech|stt|whisper|voice-clone|speech-to-text|transcri/i, 'audio'],
  [/music|musicgen|audio-gen|sound-effects|suno|udio/i, 'audio'],
  [/^3d|3d-model|tripo|mesh|threed|voxel|hunyuan3d|triposr/i, '3d'],
  [/chat-?gpt|llama|mistral|llm|qwen\d|text-generation|qwen2|qwen3/i, 'text'],
];
function groupFromReplicate(name, collections) {
  const task = namedTask(name);
  if (task) return inferGroupOf(task);
  const groups = new Set(collections.map((c) => COLLECTION_GROUP[c]).filter(Boolean));
  if (groups.size === 1) return groups.values().next().value;
  // Prefer a specific family match over generic LoRA naming and network order.
  for (const [re, g] of NAME_RULES) if (re.test(name) && (!groups.size || groups.has(g))) return g;
  if (groups.size) return [...groups].sort()[0];
  return 'other';
}
/** Replicate's openapi_schema -> normalized ParamSpec shape. */
export function replicateInputSchema(latestVersion) {
  const schema = latestVersion?.openapi_schema || latestVersion?._extras?.dereferenced_openapi_schema;
  if (!schema || typeof schema !== 'object') return { params: {}, defaults: {} };
  const components = schema.components?.schemas || {};
  const ctx = { schemas: components, docs: [schema] };
  let input = components.Input || null;
  if (!input) {
    const reqBodySchema = jsonRequestSchema(schema.paths?.['/predictions']?.post?.requestBody, schema);
    if (reqBodySchema) {
      const flatReq = flattenObjectSchema(reqBodySchema, ctx);
      if (flatReq.properties.input) input = flatReq.properties.input;
    }
  }
  if (!input) return { params: {}, defaults: {} };
  return extractObjectParams(input, ctx);
}
/** One Replicate model record (from /v1/models/{owner}/{name}) -> catalog row. */
export function normalizeReplicateModel(m, collections = []) {
  const name = m.name ? `${m.owner}/${m.name}` : String(m.url || '').replace('https://api.replicate.com/v1/models/', '');
  const latest = m.latest_version || null;
  const { params, defaults } = replicateInputSchema(latest);
  const ownerTask = /^d33pstatetech-stack\/aznten(?:_replicate|-flux\.1-dev-replicate)$/i.test(name) ? 'Text to Image' : null;
  const group = ownerTask ? inferGroupOf(ownerTask) : groupFromReplicate(name, collections);
  const tasks = [...new Set(collections.map(taskCategory).filter((c) => c && inferGroupOf(c) === group))];
  const category = ownerTask || namedTask(name) || (tasks.length === 1 ? tasks[0] : group.charAt(0).toUpperCase() + group.slice(1));
  return {
    id: name, name,
    description: String(m.description || '').slice(0, 500),
    category,
    family: null, group_of: group,
    cost: 0, cost_currency: 'USD', dynamic_pricing: 0,
    endpoint: '', estimate_endpoint: null,
    playground_url: m.url || `https://replicate.com/${name}`,
    llms_txt_url: null,
    version_id: latest?.id || null,
    run_count: m.run_count || 0, is_official: m.is_official ? 1 : 0,
    schema: params, defaults,
  };
}

// ─────────────────────────── write to D1 ───────────────────────────

const BATCH_MAX_STATEMENTS = 250;
const BATCH_MAX_BYTES = 400_000;
const SCHEMA_PAGE = 200;
const SYNC_COOLDOWN_SECONDS = 2 * 60 * 60;
const SYNC_LEASE_SECONDS = 30 * 60;

function sqlNow() {
  return new Date().toISOString().replace('T', ' ').slice(0, 19);
}

function safeParse(text) {
  try { const v = JSON.parse(text || '{}'); return v && typeof v === 'object' ? v : {}; } catch { return {}; }
}

// Acquire on the database, not in Worker memory: other tabs and isolates share this lease.
async function claimCatalogSync(DB, provider) {
  const { meta } = await DB.prepare(`
    INSERT INTO catalog_meta (provider, detail_json, sync_state) VALUES (?, json_object('started_at', datetime('now')), 'syncing')
    ON CONFLICT(provider) DO UPDATE SET detail_json = excluded.detail_json, sync_state = 'syncing', sync_error = NULL
    WHERE (catalog_meta.sync_state <> 'syncing' OR coalesce(datetime(json_extract(
      CASE WHEN json_valid(catalog_meta.detail_json) THEN catalog_meta.detail_json ELSE '{}' END, '$.started_at'
    )), '') <= datetime('now', ?))
    AND (catalog_meta.sync_state <> 'ok' OR coalesce(datetime(catalog_meta.last_sync), '') <= datetime('now', ?))`
  ).bind(provider, `-${SYNC_LEASE_SECONDS} seconds`, `-${SYNC_COOLDOWN_SECONDS} seconds`).run();
  return meta.changes === 1;
}

async function recordSyncFailure(DB, provider, error) {
  try {
    await DB.prepare(`UPDATE catalog_meta SET sync_state = 'failed', sync_error = ?, detail_json = json_object('error', ?)
      WHERE provider = ?`).bind(error.slice(0, 500), error.slice(0, 500), provider).run();
  } catch { /* D1 may be out of writes; the sync lease will expire. */ }
}

/** The catalog signal for one provider (or all of them). Never throws. */
export async function readCatalogMeta(env, provider = null) {
  const DB = env && env.DB;
  if (!DB) return [];
  const shape = (r, state) => ({
    provider: r.provider,
    state: state || r.sync_state || 'unknown',
    last_sync: r.last_sync || null,
    total_models: r.total_models ?? 0,
    error: r.sync_error || null,
    detail: safeParse(r.detail_json),
  });
  const query = async (cols) => {
    const sql = `SELECT ${cols} FROM catalog_meta${provider ? ' WHERE provider = ?' : ''} ORDER BY provider`;
    const stmt = DB.prepare(sql);
    const { results } = await (provider ? stmt.bind(provider) : stmt).all();
    return results || [];
  };
  try {
    return (await query('provider, last_sync, total_models, detail_json, sync_state, sync_error')).map((r) => shape(r));
  } catch {
    try {
      return (await query('provider, last_sync, total_models, detail_json')).map((r) => shape(r, 'unknown'));
    } catch { return []; }
  }
}

const MODEL_COLUMNS = ['name', 'description', 'category', 'family', 'group_of', 'cost', 'cost_currency',
  'dynamic_pricing', 'endpoint', 'estimate_endpoint', 'playground_url', 'llms_txt_url', 'version_id', 'run_count', 'is_official'];

/** Apply a delta. Do not rewrite an unchanged row, or touch unrelated indexes on updates. */
export async function writeCatalog(env, provider, rows, detail = {}) {
  const DB = env.DB;
  const { results: existing } = await DB.prepare(`SELECT id, ${MODEL_COLUMNS.join(', ')} FROM models WHERE provider = ?`).bind(provider).all();
  const models = new Map(existing.map((r) => [r.id, r]));
  const incoming = new Map(rows.map((r) => [r.id, r]));
  if (incoming.size !== rows.length) throw new Error('Duplicate model IDs; the existing catalog was kept.');
  const encoder = new TextEncoder();
  const batches = [[]];
  let bytes = 0;
  const add = (sql, ...args) => {
    const size = sql.length + encoder.encode(JSON.stringify(args)).length;
    let batch = batches.at(-1);
    if (batch.length && (batch.length >= BATCH_MAX_STATEMENTS || bytes + size > BATCH_MAX_BYTES)) {
      batch = [];
      batches.push(batch);
      bytes = 0;
    }
    batch.push(DB.prepare(sql).bind(...args));
    bytes += size;
  };
  const changes = { inserted_models: 0, updated_models: 0, removed_models: 0, changed_schemas: 0, removed_schemas: 0 };
  const pendingSchemas = new Map();
  for (const r of rows) {
    const values = [r.name, r.description || '', r.category || '', r.family || null, r.group_of || null,
      r.cost || 0, r.cost_currency || 'USD', r.dynamic_pricing ? 1 : 0, r.endpoint || '', r.estimate_endpoint || null,
      r.playground_url || null, r.llms_txt_url || null, r.version_id || null, r.run_count || 0, r.is_official ? 1 : 0];
    const stored = models.get(r.id);
    if (!stored) {
      add(`INSERT INTO models (provider, id, ${MODEL_COLUMNS.join(', ')}) VALUES (?, ?, ${values.map(() => '?').join(', ')})`, provider, r.id, ...values);
      changes.inserted_models++;
    } else {
      const changed = MODEL_COLUMNS.map((col, i) => [col, values[i]]).filter(([col, val]) => stored[col] !== val);
      if (changed.length) {
        add(`UPDATE models SET ${changed.map(([col]) => `${col} = ?`).join(', ')}, updated_at = datetime('now') WHERE provider = ? AND id = ?`,
          ...changed.map(([, val]) => val), provider, r.id);
        changes.updated_models++;
      }
    }
    if (r.schema && Object.keys(r.schema).length) {
      pendingSchemas.set(r.id, [JSON.stringify(r.schema), JSON.stringify(r.defaults || {})]);
    }
  }
  const withParams = pendingSchemas.size;
  const removedSchemas = [];
  const writeSchema = (id, [schema, defaults]) => {
    add(`INSERT INTO model_params (provider, model_id, schema_json, defaults_json) VALUES (?, ?, ?, ?)
      ON CONFLICT(provider, model_id) DO UPDATE SET schema_json = excluded.schema_json,
        defaults_json = excluded.defaults_json, updated_at = datetime('now')`, provider, id, schema, defaults);
    changes.changed_schemas++;
  };
  let cursor = '';
  let schemaReads = 0;
  while (true) {
    const { results } = await DB.prepare(`SELECT model_id, schema_json, defaults_json FROM model_params
      WHERE provider = ? AND model_id > ? ORDER BY model_id LIMIT ?`).bind(provider, cursor, SCHEMA_PAGE).all();
    schemaReads++;
    for (const stored of results) {
      const next = pendingSchemas.get(stored.model_id);
      if (!next) removedSchemas.push(stored.model_id);
      else if (next[0] !== stored.schema_json || next[1] !== stored.defaults_json) writeSchema(stored.model_id, next);
      pendingSchemas.delete(stored.model_id);
    }
    if (results.length < SCHEMA_PAGE) break;
    cursor = results.at(-1).model_id;
  }
  for (const [id, next] of pendingSchemas) writeSchema(id, next);

  // Retire only IDs absent from the new result, and only after upserts. A quota
  // failure halfway through a large refresh never starts by emptying the catalog.
  const remove = (table, column, ids) => {
    for (let i = 0; i < ids.length; i += 200) {
      add(`DELETE FROM ${table} WHERE provider = ? AND ${column} IN (SELECT value FROM json_each(?))`,
        provider, JSON.stringify(ids.slice(i, i + 200)));
    }
  };
  const removedModels = [...models.keys()].filter((id) => !incoming.has(id));
  remove('model_params', 'model_id', removedSchemas);
  remove('models', 'id', removedModels);
  changes.removed_models = removedModels.length;
  changes.removed_schemas = removedSchemas.length;
  const syncedAt = sqlNow();
  add(`UPDATE catalog_meta SET last_sync = ?, total_models = ?, detail_json = ?, sync_state = 'ok', sync_error = NULL WHERE provider = ?`,
    syncedAt, rows.length, JSON.stringify({ ...detail, synced_at: syncedAt, total_models: rows.length, with_params: withParams, changes }), provider);
  // Leave room under the D1 call ceiling for admission, metadata reads and failure reporting.
  if (schemaReads + batches.length > 44) throw new Error('Catalog delta exceeds the D1 request budget; the existing catalog was kept.');
  for (const batch of batches) await DB.batch(batch);
  return { total: rows.length, with_params: withParams, added: rows.length - existing.length, previous: existing.length, atomic: batches.length === 1, changes };
}

/**
 * Sync one provider's catalog through its adapter. The adapter owns every
 * upstream difference (pagination, concurrency, caps, normalisation); this
 * function only records the signal and writes the rows.
 *
 * Admission must succeed before starting any upstream requests or background work.
 */
export async function syncProvider(env, provider, extra = {}, backgroundCtx = null) {
  if (!provider || typeof provider.syncCatalog !== 'function' || typeof provider.normalizeCatalog !== 'function') {
    return json({ error: 'unknown provider' }, 404);
  }
  let claimed;
  try {
    claimed = await claimCatalogSync(env.DB, provider.id);
  } catch {
    return json({ error: 'Catalog refresh unavailable: D1 could not record the sync. Existing models were kept.', provider: provider.id }, 503);
  }
  if (!claimed) {
    const [meta] = await readCatalogMeta(env, provider.id);
    const active = meta?.state === 'syncing';
    const timestamp = active ? meta.detail.started_at : meta?.last_sync;
    const seconds = active ? SYNC_LEASE_SECONDS : SYNC_COOLDOWN_SECONDS;
    const timestampMs = Date.parse(String(timestamp || '').replace(' ', 'T') + 'Z');
    const retry = Math.max(1, Math.ceil((timestampMs + seconds * 1000 - Date.now()) / 1000) || seconds);
    return json({ error: active ? 'Catalog refresh already running.' : `Catalog refreshed recently. Try again in ${Math.ceil(retry / 60)} min.`,
      provider: provider.id, retry_after: retry }, 429, { 'Retry-After': String(retry) });
  }
  const work = refreshCatalog(env, provider, extra);
  if (!backgroundCtx) return work;
  bg(backgroundCtx, work);
  return json({ ok: true, background: true, state: 'syncing', provider: provider.id, status_url: '/api/catalog/status' }, 202);
}

async function refreshCatalog(env, provider, extra) {
  const started = Date.now();
  let res, rows;
  try {
    res = await provider.syncCatalog(env, {
      extraModels: extra.extraModels,
      maxModels: extra.maxModels,
      concurrency: extra.concurrency,
    });
    if (!res.ok) throw new Error(res.error);
    rows = provider.normalizeCatalog(res);
    if (!rows.length) throw new Error('Upstream returned no models; the existing catalog was kept.');
  } catch (e) {
    const error = String(e?.message || e);
    await recordSyncFailure(env.DB, provider.id, error);
    return json({ error, sync_state: 'failed', provider: provider.id }, 502);
  }

  let stats;
  try {
    stats = await writeCatalog(env, provider.id, rows, {
      truncated: !!res.truncated, scanned: res.scanned ?? rows.length,
      missing: res.missing ?? 0, unavailable: res.unavailable ?? 0, max_models: res.maxModels ?? null,
    });
  } catch (e) {
    const error = 'Catalog write failed: ' + String(e?.message || e);
    await recordSyncFailure(env.DB, provider.id, error);
    return json({ error, sync_state: 'failed', provider: provider.id }, 500);
  }
  return json({
    ok: true,
    provider: provider.id,
    ...stats,
    sync_state: 'ok',
    truncated: !!res.truncated,
    scanned: res.scanned ?? rows.length,
    missing: res.missing ?? 0,
    unavailable: res.unavailable ?? 0,
    max_models: res.maxModels ?? null,
    took_ms: Date.now() - started,
    synced_at: new Date().toISOString(),
  });
}
