-- Phase 2 integration and Phase 3 Studio expand-only schema.
-- Covers Cross-Episode Series DAM (workspace_entities) and Frame.io-style review links/comments.
-- MasterKeyPoolProvisioner uses per-workspace disabled sentinel rows in maas_sub_keys
-- via ensureMasterPoolAnchorRow() so charge_operations(workspace_id, key_id) FK stays 100% enforced
-- with zero DDL mutation or locks on maas_sub_keys.
-- Note: migrateDatabase() executes each migration inside a single BEGIN/COMMIT
-- transaction with pg_advisory_xact_lock, so indexes here are intentionally non-concurrent.

CREATE TABLE IF NOT EXISTS workspace_entities (
  workspace_id          TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  id                    TEXT NOT NULL,
  kind                  TEXT NOT NULL,
  name                  TEXT NOT NULL,
  description           TEXT NOT NULL DEFAULT '',
  reference_assets_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  voice_id              TEXT,
  prompt_anchor         TEXT NOT NULL DEFAULT '',
  updated_by            TEXT REFERENCES users(id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_entities_ws_kind
  ON workspace_entities (workspace_id, kind, updated_at DESC);

CREATE TABLE IF NOT EXISTS review_links (
  id             TEXT PRIMARY KEY,
  token_sha256   TEXT NOT NULL UNIQUE,
  workspace_id   TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  project_id     TEXT NOT NULL,
  title          TEXT NOT NULL,
  asset_rel      TEXT NOT NULL,
  password_hash  TEXT,
  allow_download BOOLEAN NOT NULL DEFAULT false,
  status         TEXT NOT NULL DEFAULT 'in_review'
    CHECK (status IN ('draft','in_review','approved','changes_requested')),
  expires_at     TIMESTAMPTZ,
  created_by     TEXT REFERENCES users(id),
  revoked_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_review_links_ws_project
  ON review_links (workspace_id, project_id, created_at DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS review_comments (
  id              BIGSERIAL PRIMARY KEY,
  review_link_id  TEXT NOT NULL REFERENCES review_links(id) ON DELETE CASCADE,
  author_name     TEXT NOT NULL,
  author_user_id  TEXT,
  timecode_ms     INT NOT NULL CHECK (timecode_ms >= 0),
  body            TEXT NOT NULL,
  annotation_json JSONB,
  resolved        BOOLEAN NOT NULL DEFAULT false,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_review_comments_link_time
  ON review_comments (review_link_id, timecode_ms ASC, id ASC);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE workspace_entities, review_links, review_comments TO opentv;
    GRANT USAGE, SELECT ON SEQUENCE review_comments_id_seq TO opentv;
  END IF;
END
$$;
