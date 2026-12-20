-- subq-studio 0002: numeric run cost + an explicit catalog sync signal.
--
-- 1. runs.cost_usd — `cost_hint` is a JSON string in a TEXT column, so there was
--    no way to report spend. Old rows keep their cost_hint; new runs write both.
-- 2. catalog_meta.sync_state / sync_error — the catalog write is delete-then-
--    insert, so a crash mid-sync has to be detectable. /api/models,
--    /api/catalog/status and /api/health surface this column.
--
-- Additive only: no column is dropped or renamed (AGENTS.md "Migrations are
-- additive"). Apply with `npm run db:migrate:local|remote`.

ALTER TABLE runs ADD COLUMN cost_usd REAL;
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
CREATE INDEX IF NOT EXISTS idx_runs_cost ON runs(cost_usd);

ALTER TABLE catalog_meta ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE catalog_meta ADD COLUMN sync_error TEXT;

-- Rows that were synced before this migration existed are known-good.
UPDATE catalog_meta SET sync_state = 'ok' WHERE last_sync IS NOT NULL AND sync_state = 'unknown';
