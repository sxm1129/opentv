-- U-P3-01 real-time collaborative canvas CRDT compacted snapshot table.
-- Expand-only schema migration anchored on project_meta_docs.
-- Keep canvas_crdt_ops rows intact so lagging SSE Last-Event-ID clients never lose ops.

CREATE TABLE IF NOT EXISTS canvas_crdt_snapshots (
  workspace_id TEXT NOT NULL,
  project_id   TEXT NOT NULL,
  doc_kind     TEXT NOT NULL DEFAULT 'canvas' CHECK (doc_kind = 'canvas'),
  canvas_id    TEXT NOT NULL,
  last_seq     BIGINT NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  doc_json     JSONB NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project_id, canvas_id),
  FOREIGN KEY (workspace_id, project_id, doc_kind, canvas_id)
    REFERENCES project_meta_docs(workspace_id, project_id, doc_kind, doc_id) ON DELETE CASCADE
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE canvas_crdt_snapshots TO opentv;
  END IF;
END
$$;
