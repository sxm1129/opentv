-- Phase 1 operational indexes and append-only admin audit log.
-- Note: migrateDatabase() executes each migration file inside a single BEGIN/COMMIT
-- transaction block with pg_advisory_xact_lock, so CREATE INDEX CONCURRENTLY cannot
-- run here (PostgreSQL forbids CONCURRENTLY inside a transaction block).

-- Partial index for active job counts and scheduler dashboards.
CREATE INDEX IF NOT EXISTS idx_cloud_jobs_active_status
  ON cloud_jobs (status, created_at)
  WHERE status IN ('queued', 'running', 'waiting');

-- Partial index for open/in-flight billing charge operations.
CREATE INDEX IF NOT EXISTS idx_charge_ops_open_state
  ON charge_operations (state, updated_at)
  WHERE state IN ('reserved', 'dispatching', 'pending', 'unknown');

-- Partial index for retired S3 object garbage collection.
CREATE INDEX IF NOT EXISTS idx_asset_versions_retired_gc
  ON asset_versions (updated_at ASC)
  WHERE state = 'retired';

-- Append-only administrative mutation audit log.
CREATE TABLE IF NOT EXISTS admin_audit_logs (
  id           BIGSERIAL PRIMARY KEY,
  operator_id  TEXT NOT NULL,
  action       TEXT NOT NULL,
  target_type  TEXT NOT NULL,
  target_id    TEXT,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  request_id   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_created_at
  ON admin_audit_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_audit_logs_target
  ON admin_audit_logs (target_type, target_id, created_at DESC);

-- Double-enforce append-only admin_audit_logs privileges when the runtime role exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE admin_audit_logs FROM opentv;
    GRANT SELECT, INSERT ON TABLE admin_audit_logs TO opentv;
    GRANT USAGE, SELECT ON SEQUENCE admin_audit_logs_id_seq TO opentv;
  END IF;
END
$$;
