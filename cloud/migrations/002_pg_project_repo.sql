-- Additive Phase 2 schema seam: PostgreSQL JSONB storage for ProjectMetaRepository
CREATE TABLE IF NOT EXISTS project_meta_docs (
  workspace_id TEXT NOT NULL,
  project_id   TEXT NOT NULL,
  doc_kind     TEXT NOT NULL CHECK (doc_kind IN ('project', 'canvas')),
  doc_id       TEXT NOT NULL,
  doc_json     JSONB NOT NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, project_id, doc_kind, doc_id),
  FOREIGN KEY (workspace_id, project_id)
    REFERENCES projects_index(workspace_id, project_id) ON DELETE CASCADE
);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'opentv') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE project_meta_docs TO opentv;
  END IF;
END
$$;
