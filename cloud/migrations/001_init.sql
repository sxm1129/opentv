CREATE TABLE IF NOT EXISTS schema_migrations (
  version           TEXT PRIMARY KEY,
  checksum          TEXT NOT NULL,
  applied_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 1. Users, tenant UI preferences, and email verification codes
CREATE TABLE users (
  id                TEXT PRIMARY KEY,
  email             TEXT NOT NULL UNIQUE,
  password_hash     TEXT NOT NULL,
  display_name      TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  default_ws_id     TEXT,
  settings_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at     TIMESTAMPTZ
);

CREATE TABLE email_verifications (
  id                BIGSERIAL PRIMARY KEY,
  email             TEXT NOT NULL,
  purpose           TEXT NOT NULL CHECK (purpose IN ('signup', 'login', 'reset_password')),
  code_sha256       TEXT NOT NULL,
  attempts          INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  requester_ip      TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  consumed_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_email_verif_lookup ON email_verifications (email, purpose, expires_at DESC);
CREATE INDEX idx_email_verif_ip ON email_verifications (requester_ip, created_at DESC) WHERE requester_ip IS NOT NULL;

-- 2. Workspaces (distinct from VideoOrder.workspaceId='aiapbot'), members, sessions, invites
CREATE TABLE workspaces (
  id                     TEXT PRIMARY KEY,
  slug                   TEXT NOT NULL UNIQUE,
  name                   TEXT NOT NULL,
  kind                   TEXT NOT NULL DEFAULT 'personal' CHECK (kind IN ('personal', 'team')),
  owner_user_id          TEXT NOT NULL REFERENCES users(id),
  status                 TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen')),
  max_concurrent         INT NOT NULL DEFAULT 2 CHECK (max_concurrent > 0),
  max_ffmpeg_slots       INT NOT NULL DEFAULT 1 CHECK (max_ffmpeg_slots > 0),
  storage_limit_bytes    BIGINT NOT NULL DEFAULT 10737418240 CHECK (storage_limit_bytes >= 0),
  storage_reserved_bytes BIGINT NOT NULL DEFAULT 0 CHECK (storage_reserved_bytes >= 0),
  default_models_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE users ADD CONSTRAINT fk_users_default_ws
  FOREIGN KEY (default_ws_id) REFERENCES workspaces(id) ON DELETE SET NULL;

CREATE TABLE workspace_members (
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role              TEXT NOT NULL DEFAULT 'owner' CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  joined_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, user_id)
);

CREATE TABLE sessions (
  id                TEXT PRIMARY KEY,
  token_sha256      TEXT NOT NULL UNIQUE,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_ws_id      TEXT NOT NULL,
  csrf_token        TEXT NOT NULL,
  ip_address        TEXT,
  user_agent        TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (active_ws_id, user_id)
    REFERENCES workspace_members(workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX idx_sessions_user ON sessions (user_id, expires_at);

CREATE TABLE invite_codes (
  code_sha256       TEXT PRIMARY KEY,
  code_hint         TEXT NOT NULL,
  grant_micro       BIGINT NOT NULL DEFAULT 50000000 CHECK (grant_micro >= 0),
  daily_limit_micro BIGINT NOT NULL DEFAULT 20000000 CHECK (daily_limit_micro >= 0),
  max_uses          INT NOT NULL DEFAULT 1 CHECK (max_uses > 0),
  used_count        INT NOT NULL DEFAULT 0 CHECK (used_count BETWEEN 0 AND max_uses),
  target_ws_id      TEXT REFERENCES workspaces(id),
  note              TEXT,
  expires_at        TIMESTAMPTZ,
  revoked_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. Project ownership index and publication lifecycle
CREATE TABLE projects_index (
  project_id        TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by        TEXT REFERENCES users(id),
  name              TEXT NOT NULL DEFAULT '',
  storage_bytes     BIGINT NOT NULL DEFAULT 0 CHECK (storage_bytes >= 0),
  publication       TEXT NOT NULL DEFAULT 'preparing'
    CHECK (publication IN ('preparing', 'ready', 'deleting', 'aborted')),
  deleted_at        TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, project_id)
);
CREATE INDEX idx_projects_ws ON projects_index (workspace_id)
  WHERE deleted_at IS NULL AND publication = 'ready';

-- 4. Encrypted MaaS sub-key pool (draining preserves accountHash recovery)
CREATE TABLE maas_sub_keys (
  id                TEXT PRIMARY KEY,
  key_fingerprint   TEXT NOT NULL UNIQUE,
  key_hint          TEXT NOT NULL,
  ciphertext_b64    TEXT NOT NULL,
  iv_b64            TEXT NOT NULL,
  auth_tag_b64      TEXT NOT NULL,
  key_version       INT NOT NULL DEFAULT 1,
  status            TEXT NOT NULL DEFAULT 'available'
    CHECK (status IN ('available', 'assigned', 'draining', 'disabled')),
  workspace_id      TEXT REFERENCES workspaces(id),
  assigned_at       TIMESTAMPTZ,
  last_error        TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, id),
  CHECK (
    (status = 'available' AND workspace_id IS NULL) OR
    (status IN ('assigned', 'draining') AND workspace_id IS NOT NULL) OR
    status = 'disabled'
  )
);
CREATE UNIQUE INDEX idx_maas_keys_active_ws ON maas_sub_keys (workspace_id) WHERE status = 'assigned';
CREATE INDEX idx_maas_keys_pool ON maas_sub_keys (status, created_at) WHERE status = 'available';
CREATE INDEX idx_maas_keys_recovery ON maas_sub_keys (workspace_id, key_fingerprint)
  WHERE status IN ('assigned', 'draining');

-- 5. Workspace quotas and per-business-date caps
CREATE TABLE workspace_quotas (
  workspace_id      TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  balance_micro     BIGINT NOT NULL DEFAULT 0 CHECK (balance_micro >= 0),
  reserved_micro    BIGINT NOT NULL DEFAULT 0 CHECK (reserved_micro >= 0),
  daily_limit_micro BIGINT NOT NULL DEFAULT 20000000 CHECK (daily_limit_micro >= 0),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE quota_days (
  workspace_id      TEXT NOT NULL REFERENCES workspace_quotas(workspace_id) ON DELETE CASCADE,
  business_date     DATE NOT NULL,
  limit_micro       BIGINT NOT NULL CHECK (limit_micro >= 0),
  held_micro        BIGINT NOT NULL DEFAULT 0 CHECK (held_micro >= 0),
  charged_micro     BIGINT NOT NULL DEFAULT 0 CHECK (charged_micro >= 0),
  PRIMARY KEY (workspace_id, business_date)
);

-- 6. Persistent HttpJobs records, charge operations, and append-only ledger
CREATE TABLE cloud_jobs (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id),
  user_id             TEXT NOT NULL REFERENCES users(id),
  project_id          TEXT NOT NULL,
  resolved_project_id TEXT,
  canvas_id           TEXT,
  node_id             TEXT,
  job_kind            TEXT NOT NULL,
  resource_class      TEXT NOT NULL DEFAULT 'remote' CHECK (resource_class IN ('remote', 'ffmpeg')),
  status              TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'waiting', 'error', 'cancelled')),
  priority            INT NOT NULL DEFAULT 100,
  submission_key      TEXT NOT NULL,
  request_digest      TEXT NOT NULL,
  job_json            JSONB NOT NULL,
  spec_json           JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_json         JSONB,
  archive_meta_json   JSONB,
  maas_job_id         TEXT,
  worker_id           TEXT,
  run_epoch           BIGINT NOT NULL DEFAULT 0,
  lease_until         TIMESTAMPTZ,
  cancel_requested_at TIMESTAMPTZ,
  expires_at          TIMESTAMPTZ,
  error_code          TEXT,
  error_message       TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at          TIMESTAMPTZ,
  finished_at         TIMESTAMPTZ,
  UNIQUE (workspace_id, id),
  UNIQUE (workspace_id, user_id, submission_key),
  FOREIGN KEY (workspace_id, resolved_project_id)
    REFERENCES projects_index(workspace_id, project_id)
);
CREATE INDEX idx_cloud_jobs_project ON cloud_jobs (workspace_id, resolved_project_id, created_at DESC);
CREATE INDEX idx_cloud_jobs_lease ON cloud_jobs (lease_until) WHERE status = 'running';

CREATE TABLE charge_operations (
  workspace_id             TEXT NOT NULL,
  op_id                    TEXT NOT NULL,
  job_id                   TEXT NOT NULL,
  node_id                  TEXT,
  batch_idx                INT,
  call_idx                 INT NOT NULL,
  key_id                   TEXT NOT NULL,
  order_id                 TEXT,
  task_id                  TEXT,
  request_digest           TEXT NOT NULL,
  upstream_idempotency_key TEXT NOT NULL,
  business_date            DATE NOT NULL,
  quote_json               JSONB NOT NULL,
  estimate_micro           BIGINT NOT NULL CHECK (estimate_micro > 0),
  actual_micro             BIGINT CHECK (actual_micro >= 0),
  state                    TEXT NOT NULL
    CHECK (state IN ('reserved', 'dispatching', 'pending', 'unknown', 'settled', 'released')),
  CHECK (state <> 'settled' OR actual_micro IS NOT NULL),
  delivery                 TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery IN ('pending', 'saved', 'failed', 'not_applicable')),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, op_id),
  UNIQUE (workspace_id, upstream_idempotency_key),
  FOREIGN KEY (workspace_id, job_id) REFERENCES cloud_jobs(workspace_id, id),
  FOREIGN KEY (workspace_id, key_id) REFERENCES maas_sub_keys(workspace_id, id),
  FOREIGN KEY (workspace_id, business_date) REFERENCES quota_days(workspace_id, business_date)
);
CREATE INDEX idx_charge_reconcile ON charge_operations (state, updated_at);
CREATE INDEX idx_charge_by_task ON charge_operations (workspace_id, key_id, task_id);

CREATE TABLE quota_ledger (
  id                BIGSERIAL PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id),
  op_id             TEXT,
  entry_type        TEXT NOT NULL CHECK (entry_type IN ('GRANT', 'RESERVE', 'SETTLE', 'RELEASE', 'ADJUST')),
  delta_balance     BIGINT NOT NULL,
  delta_reserved    BIGINT NOT NULL DEFAULT 0,
  overshoot_micro   BIGINT NOT NULL DEFAULT 0 CHECK (overshoot_micro >= 0),
  balance_after     BIGINT NOT NULL,
  idempotency_key   TEXT NOT NULL UNIQUE,
  modality          TEXT,
  model_id          TEXT,
  project_id        TEXT,
  maas_job_id       TEXT,
  meta_json         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, op_id) REFERENCES charge_operations(workspace_id, op_id),
  CHECK (entry_type IN ('GRANT', 'ADJUST') OR (entry_type IN ('RESERVE', 'SETTLE', 'RELEASE') AND op_id IS NOT NULL))
);
CREATE UNIQUE INDEX idx_ledger_one_hold ON quota_ledger (workspace_id, op_id) WHERE entry_type = 'RESERVE';
CREATE UNIQUE INDEX idx_ledger_one_outcome ON quota_ledger (workspace_id, op_id)
  WHERE entry_type IN ('SETTLE', 'RELEASE');
CREATE INDEX idx_ledger_ws_time ON quota_ledger (workspace_id, created_at DESC);

-- 7. Decoupled execution slot leases and immutable asset versions
CREATE TABLE resource_limits (
  resource_class    TEXT PRIMARY KEY CHECK (resource_class IN ('remote', 'ffmpeg')),
  capacity          INT NOT NULL CHECK (capacity > 0)
);
INSERT INTO resource_limits VALUES ('remote', 20), ('ffmpeg', 2) ON CONFLICT DO NOTHING;

CREATE TABLE work_units (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL,
  job_id            TEXT NOT NULL,
  resource_class    TEXT NOT NULL REFERENCES resource_limits(resource_class),
  priority          INT NOT NULL DEFAULT 100,
  status            TEXT NOT NULL
    CHECK (status IN ('queued', 'running', 'detached', 'done', 'failed', 'cancelled')),
  worker_id         TEXT,
  epoch             BIGINT NOT NULL DEFAULT 0,
  lease_until       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, job_id) REFERENCES cloud_jobs(workspace_id, id)
);
CREATE INDEX idx_unit_pick ON work_units (resource_class, priority, created_at, id) WHERE status = 'queued';
CREATE INDEX idx_unit_live ON work_units (resource_class, workspace_id, lease_until) WHERE status = 'running';

CREATE TABLE asset_versions (
  workspace_id      TEXT NOT NULL,
  project_id        TEXT NOT NULL,
  rel               TEXT NOT NULL,
  version_id        TEXT NOT NULL,
  object_key        TEXT NOT NULL UNIQUE,
  size_bytes        BIGINT NOT NULL CHECK (size_bytes >= 0),
  sha256            TEXT NOT NULL,
  item_json         JSONB NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('staged', 'uploaded', 'live', 'retired', 'purged')),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project_id, rel, version_id),
  FOREIGN KEY (workspace_id, project_id) REFERENCES projects_index(workspace_id, project_id)
);
CREATE UNIQUE INDEX idx_asset_current ON asset_versions (workspace_id, project_id, rel) WHERE state = 'live';
CREATE INDEX idx_asset_cleanup ON asset_versions (state, updated_at);

-- Double-enforce append-only quota_ledger privileges when the runtime role exists
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE quota_ledger FROM opentv;
    GRANT SELECT, INSERT ON TABLE quota_ledger TO opentv;
  END IF;
END
$$;
