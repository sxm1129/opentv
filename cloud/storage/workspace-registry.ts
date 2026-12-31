import path from 'node:path';
import type { CloudProjectHooks } from '../../server/cloud-contracts.ts';
import type { ProjectMetadata } from '../../shared/types.ts';
import { type PgPool, withTransaction } from '../db.ts';
import type { CloudLogger } from '../logger.ts';
import { PgS3AssetStorage } from './asset-storage.ts';
import { S3Error, type S3Client } from './s3-client.ts';

export const DEFAULT_PROJECT_DELETION_REAP_INTERVAL_MS = 60_000;

function assertSafeWorkspaceId(workspaceId: string): string {
  const clean = workspaceId.trim();
  if (!clean || clean === '.' || clean.includes('/') || clean.includes('\\') || clean.includes('..') || clean.includes('\0')) {
    throw new Error('Invalid tenant workspace ID');
  }
  return clean;
}

export class PgWorkspaceRegistry {
  private readonly pool: PgPool;
  private readonly baseProjectsRoot: string;
  private readonly s3: S3Client;
  private readonly redirectReadsEnabled: () => boolean;
  private readonly evictionEnabled: () => boolean;
  private readonly logger?: CloudLogger;
  private readonly ownedCache = new Map<string, Set<string>>();
  private readonly cacheEpoch = new Map<string, number>();

  constructor(options: {
    pool: PgPool;
    baseProjectsRoot: string;
    s3: S3Client;
    redirectReadsEnabled: () => boolean;
    evictionEnabled?: () => boolean;
    logger?: CloudLogger;
  }) {
    this.pool = options.pool;
    this.baseProjectsRoot = options.baseProjectsRoot;
    this.s3 = options.s3;
    this.redirectReadsEnabled = options.redirectReadsEnabled;
    this.evictionEnabled = options.evictionEnabled ?? (() => false);
    this.logger = options.logger;
  }

  private bumpEpoch(workspaceId: string): void {
    this.cacheEpoch.set(workspaceId, (this.cacheEpoch.get(workspaceId) ?? 0) + 1);
  }

  managedProjectsRoot(workspaceId: string): string {
    return path.join(this.baseProjectsRoot, 'workspaces', assertSafeWorkspaceId(workspaceId));
  }

  async refreshOwnedProjects(workspaceId: string): Promise<ReadonlySet<string>> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const startEpoch = this.cacheEpoch.get(workspaceId) ?? 0;
      const res = await this.pool.query<{ project_id: string }>(
        `SELECT project_id FROM projects_index
         WHERE workspace_id = $1 AND publication = 'ready' AND deleted_at IS NULL`,
        [workspaceId],
      );
      const set = new Set(res.rows.map((r) => r.project_id));
      if ((this.cacheEpoch.get(workspaceId) ?? 0) === startEpoch) {
        this.ownedCache.set(workspaceId, set);
        return set;
      }
    }
    const latest = await this.pool.query<{ project_id: string }>(
      `SELECT project_id FROM projects_index
       WHERE workspace_id = $1 AND publication = 'ready' AND deleted_at IS NULL`,
      [workspaceId],
    );
    const fallback = new Set(latest.rows.map((r) => r.project_id));
    this.ownedCache.set(workspaceId, fallback);
    return fallback;
  }

  canAccessProjectSync(workspaceId: string, projectId: string): boolean {
    const set = this.ownedCache.get(workspaceId);
    return Boolean(set && set.has(projectId));
  }

  buildProjectHooks(workspaceId: string, userId: string): CloudProjectHooks {
    const assetStorage = new PgS3AssetStorage({
      pool: this.pool,
      s3: this.s3,
      workspaceId,
      redirectReadsEnabled: this.redirectReadsEnabled,
      evictionEnabled: this.evictionEnabled,
    });

    return {
      managedProjectsRoot: (wsId) => this.managedProjectsRoot(wsId),
      listReadyProjectIds: () => this.refreshOwnedProjects(workspaceId),
      onProjectReserved: async (projectId) => {
        const res = await this.pool.query<{ project_id: string }>(
          `INSERT INTO projects_index (project_id, workspace_id, created_by, publication)
           VALUES ($1, $2, $3, 'preparing')
           ON CONFLICT (project_id) DO NOTHING
           RETURNING project_id`,
          [projectId, workspaceId, userId],
        );
        if (res.rowCount !== 1) {
          throw Object.assign(new Error('Project ID already exists'), { code: 'EEXIST' });
        }
      },
      commitCreation: async (projectId: string, project: ProjectMetadata) => {
        await withTransaction(this.pool, async (client) => {
          const updated = await client.query(
            `UPDATE projects_index
             SET publication = 'ready', name = $3, updated_at = now()
             WHERE workspace_id = $1 AND project_id = $2 AND publication = 'preparing'`,
            [workspaceId, projectId, project.name],
          );
          if (updated.rowCount !== 1) {
            const already = await client.query(
              `SELECT 1 FROM projects_index
               WHERE workspace_id = $1 AND project_id = $2 AND publication = 'ready' AND deleted_at IS NULL LIMIT 1`,
              [workspaceId, projectId],
            );
            if (already.rowCount !== 1) {
              throw new Error(`Cannot commit project ${projectId} from current state`);
            }
          }
        });
        this.bumpEpoch(workspaceId);
        // Only update ownedCache if already hydrated so cold-start caches never contain a partial subset.
        this.ownedCache.get(workspaceId)?.add(projectId);
      },
      abortCreation: async (projectId: string) => {
        // Never abort/mark a project that already committed as 'ready'.
        await this.pool.query(
          `UPDATE projects_index
           SET publication = 'aborted', updated_at = now()
           WHERE workspace_id = $1 AND project_id = $2 AND publication = 'preparing'`,
          [workspaceId, projectId],
        );
      },
      onProjectDeleted: async (projectId: string) => {
        const shouldDeletePrefix = await withTransaction(this.pool, async (client) => {
          // Match putAssetFile lock order: workspaces -> projects_index -> asset_versions.
          await client.query('SELECT id FROM workspaces WHERE id = $1 FOR UPDATE', [workspaceId]);
          const res = await client.query<{ publication: string; deleted_at: Date | null }>(
            `SELECT publication, deleted_at FROM projects_index
             WHERE workspace_id = $1 AND project_id = $2 FOR UPDATE`,
            [workspaceId, projectId],
          );
          const row = res.rows[0];
          if (!row) return false;
          if (row.deleted_at === null) {
            await client.query(
              `UPDATE projects_index
               SET publication = 'deleting', deleted_at = now(), storage_bytes = 0, updated_at = now()
               WHERE workspace_id = $1 AND project_id = $2`,
              [workspaceId, projectId],
            );
          }
          const pendingRes = await client.query<{ pending_bytes: string }>(
            `SELECT COALESCE(sum(size_bytes), 0)::text AS pending_bytes
             FROM asset_versions
             WHERE workspace_id = $1 AND project_id = $2 AND state IN ('staged', 'uploaded')`,
            [workspaceId, projectId],
          );
          await client.query(
            `UPDATE asset_versions SET state = 'purged', updated_at = now()
             WHERE workspace_id = $1 AND project_id = $2 AND state <> 'purged'`,
            [workspaceId, projectId],
          );
          const pendingBytes = BigInt(pendingRes.rows[0]?.pending_bytes ?? '0');
          if (pendingBytes > 0n) {
            await client.query(
              `UPDATE workspaces SET storage_reserved_bytes = GREATEST(0, storage_reserved_bytes - $2) WHERE id = $1`,
              [workspaceId, pendingBytes.toString()],
            );
          }
          return row.publication === 'deleting' || row.deleted_at === null;
        });
        this.bumpEpoch(workspaceId);
        this.ownedCache.get(workspaceId)?.delete(projectId);
        if (shouldDeletePrefix) {
          await this.s3.deletePrefix(`workspaces/${workspaceId}/projects/${projectId}/`);
          await this.pool.query(
            `UPDATE projects_index
             SET s3_deleted_at = COALESCE(s3_deleted_at, now()), updated_at = now()
             WHERE workspace_id = $1 AND project_id = $2 AND publication = 'deleting'`,
            [workspaceId, projectId],
          );
        }
      },
      assetStorage,
      isEvictionEnabled: this.evictionEnabled,
    };
  }

  async reapPendingProjectDeletions(
    limit = 50,
  ): Promise<{ attempted: number; completed: number; failed: number }> {
    const safeLimit = Number.isFinite(limit) ? Math.min(500, Math.trunc(limit)) : 50;
    if (safeLimit <= 0) return { attempted: 0, completed: 0, failed: 0 };
    const pending = await this.pool.query<{ workspace_id: string; project_id: string }>(
      `SELECT workspace_id, project_id
       FROM projects_index
       WHERE publication = 'deleting' AND s3_deleted_at IS NULL
       ORDER BY updated_at ASC
       LIMIT $1`,
      [safeLimit],
    );
    let completed = 0;
    let failed = 0;
    for (const row of pending.rows) {
      try {
        await this.s3.deletePrefix(`workspaces/${row.workspace_id}/projects/${row.project_id}/`);
        await this.pool.query(
          `UPDATE projects_index
           SET s3_deleted_at = COALESCE(s3_deleted_at, now()), updated_at = now()
           WHERE workspace_id = $1 AND project_id = $2 AND publication = 'deleting'`,
          [row.workspace_id, row.project_id],
        );
        completed += 1;
      } catch (error) {
        failed += 1;
        this.logger?.warn({
          event: 'S3_DELETE_REAP_FAILED',
          wsId: row.workspace_id,
          errorCategory: error instanceof S3Error ? `s3_${error.status}` : 's3_delete_error',
        });
      }
    }
    return { attempted: pending.rows.length, completed, failed };
  }
}

export function createProjectHooksCache(
  registry: Pick<PgWorkspaceRegistry, 'buildProjectHooks'>,
  maxEntries = 256,
): (workspaceId: string, userId: string) => CloudProjectHooks {
  const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.trunc(maxEntries) : 256;
  const cache = new Map<string, CloudProjectHooks>();
  return (workspaceId: string, userId: string): CloudProjectHooks => {
    const key = `${workspaceId}:${userId}`;
    const existing = cache.get(key);
    if (existing) {
      cache.delete(key);
      cache.set(key, existing);
      return existing;
    }
    const hooks = registry.buildProjectHooks(workspaceId, userId);
    cache.set(key, hooks);
    if (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    return hooks;
  };
}

export async function startProjectDeletionReaper(
  registry: PgWorkspaceRegistry,
  input: {
    logger: CloudLogger;
    isDraining: () => boolean;
    intervalMs?: number;
  },
): Promise<{ stop: () => Promise<void> }> {
  let stopped = false;
  let active: Promise<void> | undefined;
  const runOnce = (): Promise<void> => {
    if (stopped || input.isDraining() || active) return active ?? Promise.resolve();
    active = registry.reapPendingProjectDeletions()
      .then(() => undefined)
      .catch((error: unknown) => {
        const errorCategory = error instanceof Error ? error.name : 'project_deletion_reap_failed';
        input.logger.warn({ event: 'PROJECT_DELETION_REAP_FAILED', errorCategory });
      })
      .finally(() => { active = undefined; });
    return active;
  };
  await runOnce();
  const intervalMs = Math.max(10, input.intervalMs ?? DEFAULT_PROJECT_DELETION_REAP_INTERVAL_MS);
  const timer = setInterval(() => {
    if (!stopped && !input.isDraining()) void runOnce();
  }, intervalMs);
  timer.unref();
  return {
    stop: async () => {
      stopped = true;
      clearInterval(timer);
      if (active) await active;
    },
  };
}
