-- A null timestamp makes a new run immediately eligible for the next sweep.
ALTER TABLE runs ADD COLUMN next_archive_check_at TEXT;

CREATE INDEX IF NOT EXISTS idx_runs_archive_check ON runs(created_at, next_archive_check_at)
  WHERE source_app = 'studio' AND external_job_id <> ''
    AND status IN ('submitted', 'queued', 'processing', 'completed');
