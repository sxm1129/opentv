import type { CanvasDocument, ProjectMetadata } from '../../shared/types.ts';
import type { PgPool } from '../db.ts';
import type { ProjectMetaRepository } from './project-repo.ts';

function assertSafeId(value: string, label: string): string {
  const clean = value.trim();
  if (!clean || clean === '.' || clean.includes('/') || clean.includes('\\') || clean.includes('..') || clean.includes('\0')) {
    throw new Error(`Unsafe ${label}`);
  }
  return clean;
}

/** Phase 2 stateless PostgreSQL JSONB implementation of ProjectMetaRepository. */
export class PgJsonbProjectRepository implements ProjectMetaRepository {
  private readonly pool: PgPool;

  constructor(pool: PgPool) {
    this.pool = pool;
  }

  async readProject(workspaceId: string, projectId: string): Promise<ProjectMetadata | undefined> {
    const ws = assertSafeId(workspaceId, 'workspaceId');
    const pid = assertSafeId(projectId, 'projectId');
    const res = await this.pool.query<{ doc_json: ProjectMetadata }>(
      `SELECT doc_json FROM project_meta_docs
       WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'project' AND doc_id = 'project'
       LIMIT 1`,
      [ws, pid],
    );
    return res.rows[0]?.doc_json;
  }

  async writeProject(workspaceId: string, projectId: string, metadata: ProjectMetadata): Promise<void> {
    const ws = assertSafeId(workspaceId, 'workspaceId');
    const pid = assertSafeId(projectId, 'projectId');
    await this.pool.query(
      `INSERT INTO project_meta_docs (workspace_id, project_id, doc_kind, doc_id, doc_json, updated_at)
       VALUES ($1, $2, 'project', 'project', $3::jsonb, now())
       ON CONFLICT (workspace_id, project_id, doc_kind, doc_id)
       DO UPDATE SET doc_json = EXCLUDED.doc_json, updated_at = now()`,
      [ws, pid, JSON.stringify(metadata)],
    );
  }

  async listCanvasIds(workspaceId: string, projectId: string): Promise<string[]> {
    const ws = assertSafeId(workspaceId, 'workspaceId');
    const pid = assertSafeId(projectId, 'projectId');
    const res = await this.pool.query<{ doc_id: string }>(
      `SELECT doc_id FROM project_meta_docs
       WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas'
       ORDER BY doc_id ASC`,
      [ws, pid],
    );
    return res.rows.map((r) => r.doc_id);
  }

  async readCanvas(workspaceId: string, projectId: string, canvasId: string): Promise<CanvasDocument | undefined> {
    const ws = assertSafeId(workspaceId, 'workspaceId');
    const pid = assertSafeId(projectId, 'projectId');
    const cid = assertSafeId(canvasId, 'canvasId');
    const res = await this.pool.query<{ doc_json: CanvasDocument }>(
      `SELECT doc_json FROM project_meta_docs
       WHERE workspace_id = $1 AND project_id = $2 AND doc_kind = 'canvas' AND doc_id = $3
       LIMIT 1`,
      [ws, pid, cid],
    );
    return res.rows[0]?.doc_json;
  }

  async writeCanvas(workspaceId: string, projectId: string, canvasId: string, doc: CanvasDocument): Promise<void> {
    const ws = assertSafeId(workspaceId, 'workspaceId');
    const pid = assertSafeId(projectId, 'projectId');
    const cid = assertSafeId(canvasId, 'canvasId');
    await this.pool.query(
      `INSERT INTO project_meta_docs (workspace_id, project_id, doc_kind, doc_id, doc_json, updated_at)
       VALUES ($1, $2, 'canvas', $3, $4::jsonb, now())
       ON CONFLICT (workspace_id, project_id, doc_kind, doc_id)
       DO UPDATE SET doc_json = EXCLUDED.doc_json, updated_at = now()`,
      [ws, pid, cid, JSON.stringify(doc)],
    );
  }
}
