-- U-P3-01 real-time collaborative canvas CRDT ops log and ephemeral presence table.
-- Expand-only schema migration anchored on project_meta_docs / projects_index.
-- Note: migrateDatabase() executes each migration inside a single BEGIN/COMMIT
-- transaction with pg_advisory_xact_lock, so indexes here are intentionally non-concurrent.

CREATE TABLE IF NOT EXISTS canvas_crdt_ops (
  workspace_id TEXT NOT NULL,
  project_id   TEXT NOT NULL,
  doc_kind     TEXT NOT NULL DEFAULT 'canvas' CHECK (doc_kind = 'canvas'),
  canvas_id    TEXT NOT NULL,
  op_id        TEXT NOT NULL,
  seq          BIGSERIAL NOT NULL,
  actor_id     TEXT NOT NULL,
  clock        BIGINT NOT NULL CHECK (clock >= 0),
  collection   TEXT NOT NULL CHECK (collection IN ('nodes', 'edges', 'meta')),
  item_key     TEXT NOT NULL,
  value_json   JSONB,
  deleted      BOOLEAN NOT NULL DEFAULT false,
  client_ts_ms BIGINT NOT NULL CHECK (client_ts_ms >= 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project_id, canvas_id, op_id),
  UNIQUE (workspace_id, project_id, canvas_id, seq),
  FOREIGN KEY (workspace_id, project_id, doc_kind, canvas_id)
    REFERENCES project_meta_docs(workspace_id, project_id, doc_kind, doc_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_canvas_crdt_ops_seq
  ON canvas_crdt_ops (workspace_id, project_id, canvas_id, seq);

CREATE TABLE IF NOT EXISTS canvas_presence (
  workspace_id  TEXT NOT NULL,
  project_id    TEXT NOT NULL,
  canvas_id     TEXT NOT NULL,
  actor_id      TEXT NOT NULL,
  presence_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project_id, canvas_id, actor_id),
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES projects_index(workspace_id, project_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_canvas_presence_ttl
  ON canvas_presence (workspace_id, project_id, canvas_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_canvas_presence_updated_at
  ON canvas_presence (updated_at);

DO $$
DECLARE
  seq_name TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE canvas_crdt_ops, canvas_presence TO opentv;
    seq_name := pg_get_serial_sequence('canvas_crdt_ops', 'seq');
    IF seq_name IS NOT NULL THEN
      EXECUTE format('GRANT USAGE, SELECT ON SEQUENCE %s TO opentv', seq_name);
    END IF;
  END IF;
END
$$;
