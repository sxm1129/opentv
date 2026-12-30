-- Additive Batch 2 hardening: SMTP delivery failure flag, S3 deletion tombstone, and persistent login lockout
ALTER TABLE email_verifications ADD COLUMN IF NOT EXISTS delivery_failed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE projects_index ADD COLUMN IF NOT EXISTS s3_deleted_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_projects_deleting_s3 ON projects_index (updated_at ASC)
  WHERE publication = 'deleting' AND s3_deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS auth_login_attempts (
  email        TEXT PRIMARY KEY,
  failures     INT NOT NULL DEFAULT 0 CHECK (failures >= 0),
  locked_until TIMESTAMPTZ,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE auth_login_attempts TO opentv;
  END IF;
END
$$;
