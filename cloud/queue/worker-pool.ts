import type { WorkflowJob } from '../../shared/types.ts';
import type { PgPool } from '../db.ts';

export type CloudRuntimeMode = 'all' | 'api' | 'worker-ai' | 'worker-ffmpeg';
export type CloudResourceClass = 'remote' | 'ffmpeg';

export const CLOUD_RUNTIME_MODES: ReadonlySet<CloudRuntimeMode> = new Set([
  'all',
  'api',
  'worker-ai',
  'worker-ffmpeg',
]);

export function resourceClassesForRuntimeMode(mode: CloudRuntimeMode): CloudResourceClass[] {
  switch (mode) {
    case 'all':
      return ['remote', 'ffmpeg'];
    case 'worker-ai':
      return ['remote'];
    case 'worker-ffmpeg':
      return ['ffmpeg'];
    case 'api':
      return [];
  }
}

export type CloudEventHandler = (payload: string) => void;

export interface CloudEventBridge {
  publish(channel: string, payload: string): Promise<void>;
  subscribe(channel: string, handler: CloudEventHandler): Promise<() => Promise<void>>;
  close(): Promise<void>;
}

export function createInMemoryEventBridge(): CloudEventBridge {
  const channels = new Map<string, Set<CloudEventHandler>>();
  let closed = false;

  return {
    async publish(channel, payload) {
      if (closed) return;
      const handlers = channels.get(channel);
      if (!handlers || handlers.size === 0) return;
      for (const handler of Array.from(handlers)) {
        try {
          handler(payload);
        } catch {
          // fail-open: isolate subscriber callback errors so other listeners still receive the event.
        }
      }
    },

    async subscribe(channel, handler) {
      if (closed) return async () => undefined;
      let handlers = channels.get(channel);
      if (!handlers) {
        handlers = new Set();
        channels.set(channel, handlers);
      }
      handlers.add(handler);
      return async () => {
        const current = channels.get(channel);
        if (!current) return;
        current.delete(handler);
        if (current.size === 0) channels.delete(channel);
      };
    },

    async close() {
      closed = true;
      channels.clear();
    },
  };
}

export interface ClaimedQueuedJob {
  id: string;
  workspaceId: string;
  userId: string;
  projectId: string;
  jobKind: string;
  resourceClass: CloudResourceClass;
  priority: number;
  runEpoch: string;
  workerId: string;
  leaseUntil: string;
  job: WorkflowJob;
  spec: unknown;
}

export interface ClaimNextQueuedJobInput {
  workerId: string;
  resourceClasses: readonly CloudResourceClass[];
  leaseDurationSec?: number;
}

export async function claimNextQueuedJob(
  pool: PgPool,
  input: ClaimNextQueuedJobInput,
): Promise<ClaimedQueuedJob | undefined> {
  const workerId = input.workerId.trim();
  if (!workerId) throw new Error('workerId is required');
  const classes = input.resourceClasses.filter((rc): rc is CloudResourceClass => rc === 'remote' || rc === 'ffmpeg');
  if (classes.length === 0) return undefined;
  const leaseDurationSec = Math.max(5, Math.trunc(input.leaseDurationSec ?? 45));

  const res = await pool.query<{
    id: string;
    workspace_id: string;
    user_id: string;
    project_id: string;
    job_kind: string;
    resource_class: CloudResourceClass;
    priority: number;
    run_epoch: string;
    worker_id: string;
    lease_until: Date;
    job_json: WorkflowJob;
    spec_json: unknown;
  }>(
    `WITH candidate AS (
       SELECT j.workspace_id, j.id
       FROM cloud_jobs j
       JOIN workspaces w ON w.id = j.workspace_id
       JOIN users usr ON usr.id = j.user_id
       WHERE j.status = 'queued'
         AND j.worker_id IS NULL
         AND j.cancel_requested_at IS NULL
         AND j.resource_class = ANY($1::text[])
         AND w.status = 'active'
         AND usr.status = 'active'
       ORDER BY j.priority ASC, j.created_at ASC, j.id ASC
       LIMIT 1
       FOR UPDATE OF j SKIP LOCKED
     )
     UPDATE cloud_jobs j
     SET status = 'running',
         worker_id = $2,
         run_epoch = j.run_epoch + 1,
         started_at = COALESCE(j.started_at, now()),
         lease_until = clock_timestamp() + ($3::int * interval '1 second'),
         job_json = j.job_json || '{"status":"running"}'::jsonb
     FROM candidate c
     WHERE j.workspace_id = c.workspace_id AND j.id = c.id AND j.status = 'queued'
     RETURNING j.id, j.workspace_id, j.user_id, j.project_id, j.job_kind,
               j.resource_class, j.priority, j.run_epoch::text, j.worker_id,
               j.lease_until, j.job_json, j.spec_json`,
    [classes, workerId, leaseDurationSec],
  );
  const row = res.rows[0];
  if (!row) return undefined;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    projectId: row.project_id,
    jobKind: row.job_kind,
    resourceClass: row.resource_class,
    priority: row.priority,
    runEpoch: row.run_epoch,
    workerId: row.worker_id,
    leaseUntil: row.lease_until.toISOString(),
    job: row.job_json,
    spec: row.spec_json,
  };
}
