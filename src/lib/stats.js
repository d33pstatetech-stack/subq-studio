/**
 * One source of truth for the studio's aggregate numbers.
 *
 * `/api/history/stats` and `/api/overview` used to run two different queries
 * and return two different shapes for the same data. They now both return
 * exactly this object, so the shell can pay for one of them.
 */
import { json } from './http.js';

const EMPTY = () => ({
  runs: 0,
  with_r2: 0,
  archived: 0, // alias of with_r2, kept for the Overview payload
  rated: 0,
  avg_rating: null,
  enhancements: 0,
  loras: 0,
  by_provider: [],
  by_model: [],
  top_rated_models: [],
  spend: { total_usd: 0, runs_with_cost: 0, by_provider: [], by_model: [] },
});

const isMissing = (e) => /no such (table|column)/i.test(String((e && e.message) || e));

/** Every aggregate the dashboard shows, in one shape. Never throws. */
export async function getStudioStats(env) {
  const out = EMPTY();
  const DB = env && env.DB;
  if (!DB) return out;
  const all = (sql) => DB.prepare(sql).all().then((r) => r.results || []);
  const first = (sql) => DB.prepare(sql).first();
  const soft = (p, fallback) => p.catch(() => fallback);
  try {
    const [total, withR2, rated, enh, loras, byProv, byModel, topRated] = await Promise.all([
      first('SELECT COUNT(*) AS c FROM runs'),
      first("SELECT COUNT(*) AS c FROM runs WHERE r2_keys_json != '[]'"),
      first('SELECT COUNT(*) AS c, AVG(rating) AS avg FROM runs WHERE rating IS NOT NULL'),
      first('SELECT COUNT(*) AS c FROM enhancements'),
      // The library table is seeded by the legacy import; never let it blank the rest.
      soft(first('SELECT COUNT(*) AS c FROM lora_library'), null),
      all('SELECT provider, COUNT(*) AS c FROM runs GROUP BY provider ORDER BY c DESC'),
      all('SELECT model, COUNT(*) AS c FROM runs GROUP BY model ORDER BY c DESC LIMIT 15'),
      all('SELECT model, AVG(rating) AS avg, COUNT(*) AS c FROM runs WHERE rating IS NOT NULL GROUP BY model HAVING c >= 2 ORDER BY avg DESC LIMIT 10'),
    ]);
    out.runs = total?.c || 0;
    out.with_r2 = withR2?.c || 0;
    out.archived = out.with_r2;
    out.rated = rated?.c || 0;
    out.avg_rating = rated && rated.avg != null ? Math.round(rated.avg * 100) / 100 : null;
    out.enhancements = enh?.c || 0;
    out.loras = loras?.c || 0;
    out.by_provider = byProv;
    out.by_model = byModel;
    out.top_rated_models = topRated;
  } catch (e) {
    if (!isMissing(e)) throw e;
    return out;
  }
  // Spend needs migration 0002 (runs.cost_usd); an un-migrated database keeps
  // the rest of the numbers and reports an empty spend block.
  try {
    const [total, byProv, byModel] = await Promise.all([
      first('SELECT COALESCE(SUM(cost_usd), 0) AS total, COUNT(cost_usd) AS c FROM runs'),
      all('SELECT provider, ROUND(SUM(cost_usd), 4) AS usd, COUNT(*) AS c FROM runs WHERE cost_usd IS NOT NULL GROUP BY provider ORDER BY usd DESC'),
      all('SELECT model, provider, ROUND(SUM(cost_usd), 4) AS usd, COUNT(*) AS c FROM runs WHERE cost_usd IS NOT NULL GROUP BY model, provider ORDER BY usd DESC LIMIT 15'),
    ]);
    out.spend = {
      total_usd: Math.round((Number(total?.total) || 0) * 10000) / 10000,
      runs_with_cost: total?.c || 0,
      by_provider: byProv,
      by_model: byModel,
    };
  } catch (e) {
    if (!isMissing(e)) throw e;
  }
  return out;
}

/** JSON response wrapper so both routes answer identically. */
export async function statsResponse(env) {
  try {
    return json(await getStudioStats(env));
  } catch (e) {
    return json({ error: String((e && e.message) || e) }, 500);
  }
}
