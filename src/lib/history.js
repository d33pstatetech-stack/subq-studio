/**
 * Run-history helpers that sit on top of src/lib/http.js.
 *
 * http.js owns the shared insert/patch statements; this module adds the
 * numeric `cost_usd` column (migration 0002) without duplicating them, and
 * the aggregate numbers the Overview and History pages both read.
 */
import { insertRun } from './http.js';

/**
 * Insert a run and, when a cost is known, store it as a number.
 * `cost_hint` keeps its legacy JSON-string shape for old rows and old readers.
 */
export async function insertRunWithCost(env, row, costUsd = null) {
  const id = await insertRun(env, row);
  const cost = Number(costUsd);
  if (!id || !env.DB || costUsd == null || !Number.isFinite(cost) || cost < 0) return id;
  try {
    await env.DB.prepare('UPDATE runs SET cost_usd = ? WHERE id = ?').bind(cost, id).run();
  } catch {
    // Pre-0002 schema: cost_hint still carries the value, nothing to do.
  }
  return id;
}

/**
 * Cost for a submitted job: the provider's own number when it reports one,
 * otherwise the catalog's static base price. A dynamic-pricing model has no
 * known actual cost, so it stays null (the hint keeps the base price).
 */
export function numericUsd(value) {
  if (value && typeof value === 'object') value = value.amount_usd;
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

export function resolveRunCost(data, model) {
  const live = numericUsd(data?.cost);
  if (live !== null) return { usd: live, hint: String(live) };
  const base = Number(model && model.cost);
  if (Number.isFinite(base) && base > 0) {
    const hint = JSON.stringify({ base_price_usd: base });
    return { usd: model && model.dynamic_pricing ? null : base, hint };
  }
  return { usd: null, hint: '' };
}
