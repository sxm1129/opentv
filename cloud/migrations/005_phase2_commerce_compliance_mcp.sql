-- Phase 2 expand-only schema for versioned tariffs, dual-wallet buckets,
-- payment orders, workspace PATs, compliance consents, and append-only moderation logs.
-- Note: migrateDatabase() executes each migration inside a single BEGIN/COMMIT
-- transaction with pg_advisory_xact_lock, so indexes here are intentionally non-concurrent.

CREATE TABLE IF NOT EXISTS billing_tariffs (
  id                     BIGSERIAL PRIMARY KEY,
  version                TEXT NOT NULL,
  model_id               TEXT NOT NULL,
  modality               TEXT NOT NULL,
  unit                   TEXT NOT NULL,
  currency               TEXT NOT NULL DEFAULT 'CNY',
  base_cny_per_unit      NUMERIC(18,6),
  input_cny_per_1k       NUMERIC(18,6),
  output_cny_per_1k      NUMERIC(18,6),
  resolution_multipliers JSONB NOT NULL DEFAULT '{}'::jsonb,
  platform_markup_bps    INT NOT NULL DEFAULT 0 CHECK (platform_markup_bps >= 0 AND platform_markup_bps <= 10000),
  effective_from         TIMESTAMPTZ NOT NULL DEFAULT now(),
  active                 BOOLEAN NOT NULL DEFAULT true,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (version, model_id)
);
CREATE INDEX IF NOT EXISTS idx_billing_tariffs_active_effective
  ON billing_tariffs (active, effective_from DESC, model_id);

CREATE TABLE IF NOT EXISTS wallet_buckets (
  id                  TEXT PRIMARY KEY,
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  bucket_kind         TEXT NOT NULL CHECK (bucket_kind IN ('monthly_included','topup_nonexpiring','promo_trial')),
  balance_micro       BIGINT NOT NULL CHECK (balance_micro >= 0),
  monthly_grant_micro BIGINT NOT NULL DEFAULT 0 CHECK (monthly_grant_micro >= 0),
  period_key          TEXT,
  expires_at          TIMESTAMPTZ,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wallet_buckets_ws_kind
  ON wallet_buckets (workspace_id, bucket_kind, expires_at ASC NULLS LAST);

CREATE TABLE IF NOT EXISTS payment_orders (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id           TEXT NOT NULL REFERENCES users(id),
  provider          TEXT NOT NULL CHECK (provider IN ('stripe','alipay','wechat')),
  external_order_id TEXT,
  external_event_id TEXT UNIQUE,
  currency          TEXT NOT NULL CHECK (currency IN ('CNY','USD')),
  amount_minor      BIGINT NOT NULL CHECK (amount_minor > 0),
  credit_micro      BIGINT NOT NULL CHECK (credit_micro > 0),
  bucket_kind       TEXT NOT NULL CHECK (bucket_kind IN ('monthly_included','topup_nonexpiring','promo_trial')),
  status            TEXT NOT NULL CHECK (status IN ('pending','paid','credited','refunded','failed')) DEFAULT 'pending',
  metadata_json     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  credited_at       TIMESTAMPTZ,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_orders_ws_created
  ON payment_orders (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payment_orders_provider_ext_order
  ON payment_orders (provider, external_order_id)
  WHERE external_order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS workspace_pat_tokens (
  id           TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  created_by   TEXT NOT NULL REFERENCES users(id),
  label        TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_sha256 TEXT NOT NULL UNIQUE,
  scopes       TEXT[] NOT NULL DEFAULT ARRAY['mcp:read','mcp:write']::text[],
  expires_at   TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_workspace_pat_tokens_ws
  ON workspace_pat_tokens (workspace_id, created_at DESC)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS compliance_consents (
  id             BIGSERIAL PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  policy_kind    TEXT NOT NULL CHECK (policy_kind IN ('tos','privacy','no_watermark_undertaking')),
  policy_version TEXT NOT NULL,
  accepted_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  ip_hash        TEXT
);
CREATE INDEX IF NOT EXISTS idx_compliance_consents_user_kind
  ON compliance_consents (user_id, policy_kind, accepted_at DESC);

CREATE TABLE IF NOT EXISTS content_moderation_logs (
  id           BIGSERIAL PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_id      TEXT,
  stage        TEXT NOT NULL CHECK (stage IN ('pre_submit','post_output','export')),
  provider     TEXT NOT NULL,
  decision     TEXT NOT NULL CHECK (decision IN ('allow','block','review')),
  category     TEXT,
  request_id   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_content_moderation_logs_ws_time
  ON content_moderation_logs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_content_moderation_logs_decision
  ON content_moderation_logs (decision, created_at DESC)
  WHERE decision IN ('block', 'review');

-- Safe idempotent guard for archive metadata column on cloud_jobs.
ALTER TABLE cloud_jobs ADD COLUMN IF NOT EXISTS archive_meta_json JSONB;

-- Enforce append-only content_moderation_logs privileges when the runtime role exists.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    REVOKE UPDATE, DELETE, TRUNCATE ON TABLE content_moderation_logs FROM opentv;
    GRANT SELECT, INSERT ON TABLE content_moderation_logs TO opentv;
    GRANT USAGE, SELECT ON SEQUENCE content_moderation_logs_id_seq TO opentv;
  END IF;
END
$$;
