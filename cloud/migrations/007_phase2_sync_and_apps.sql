-- Phase 2 incremental SHA-256 sync manifests, published templates marketplace, and AI App runs.
-- Expand-only schema migration.
-- Note: migrateDatabase() executes each migration inside a single BEGIN/COMMIT
-- transaction with pg_advisory_xact_lock, so indexes here are intentionally non-concurrent.

CREATE INDEX IF NOT EXISTS idx_asset_versions_ws_sha256
  ON asset_versions (workspace_id, sha256)
  WHERE state = 'live';

CREATE TABLE IF NOT EXISTS sync_manifests (
  workspace_id   TEXT NOT NULL,
  project_id     TEXT NOT NULL,
  sync_revision  BIGINT NOT NULL DEFAULT 1 CHECK (sync_revision >= 1),
  canvas_sha256  TEXT,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_client_id TEXT,
  PRIMARY KEY (workspace_id, project_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects_index(workspace_id, project_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS published_templates (
  id                    TEXT PRIMARY KEY,
  slug                  TEXT NOT NULL UNIQUE,
  workspace_id          TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  author_user_id        TEXT REFERENCES users(id),
  title                 TEXT NOT NULL,
  summary               TEXT NOT NULL DEFAULT '',
  category              TEXT NOT NULL DEFAULT 'general',
  visibility            TEXT NOT NULL DEFAULT 'workspace'
    CHECK (visibility IN ('workspace', 'public')),
  status                TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('draft', 'published', 'unlisted', 'archived')),
  app_mode              BOOLEAN NOT NULL DEFAULT false,
  sanitized_canvas_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  input_schema_json     JSONB NOT NULL DEFAULT '[]'::jsonb,
  cover_asset_rel       TEXT,
  revenue_share_bps     INT NOT NULL DEFAULT 500
    CHECK (revenue_share_bps >= 0 AND revenue_share_bps <= 1000),
  run_count             BIGINT NOT NULL DEFAULT 0 CHECK (run_count >= 0),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_published_templates_vis_status
  ON published_templates (visibility, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_published_templates_ws_updated
  ON published_templates (workspace_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS template_app_runs (
  id                  TEXT PRIMARY KEY,
  template_id         TEXT NOT NULL REFERENCES published_templates(id) ON DELETE CASCADE,
  caller_workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  caller_user_id      TEXT REFERENCES users(id),
  project_id          TEXT,
  inputs_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  status              TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'failed')),
  charge_micro        BIGINT NOT NULL DEFAULT 0 CHECK (charge_micro >= 0),
  creator_share_micro BIGINT NOT NULL DEFAULT 0 CHECK (creator_share_micro >= 0),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_template_app_runs_tpl_created
  ON template_app_runs (template_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_template_app_runs_ws_created
  ON template_app_runs (caller_workspace_id, created_at DESC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE sync_manifests, published_templates, template_app_runs TO opentv;
  END IF;
END
$$;
