import { randomUUID } from 'node:crypto';
import { redactUnhandledErrorMessage } from '../../server/asset-range.ts';
import type { JobLeaseHandle, JobSchedulerAdapter, JobScope, JobSnapshot } from '../../server/cloud-contracts.ts';
import type { WorkflowJob } from '../../shared/types.ts';
import { type PgPool, withTransaction } from '../db.ts';
import type { CloudLogger } from '../logger.ts';

export const DEFAULT_ORPHAN_RECOVERY_INTERVAL_MS = 30_000;

const PRIVATE_JOB_KINDS = new Set(['import', 'template-project']);
const MAX_RESULT_JSON_BYTES = 256 * 1024;

export interface PgJobSchedulerOptions {
  pool: PgPool;
  workerId?: string;
  globalQueueLimit?: number;
  workspaceQueueLimit?: number;
  leaseDurationSec?: number;
  leaseRenewMs?: number;
  pollIntervalMs?: number;
}

export class IdempotencyConflictError extends Error {
  readonly status = 409;
  readonly code = 'idempotency_conflict';

  constructor(message = 'Idempotency key reused with a different request digest') {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

export class QueueCapacityError extends Error {
  readonly status = 429;
  readonly code = 'queue_capacity_reached';

  constructor(message = 'Job queue capacity reached') {
    super(message);
    this.name = 'QueueCapacityError';
  }
}

function redactSchedulerText(raw: string): string {
  return redactUnhandledErrorMessage(raw)
    .replace(/(?:^|(?<=[\s'"(=,:]))\/(?:data|opt|srv|mnt|etc|root|app|workspaces)\/[^\s'"`),;]+/g, '[redacted]');
}

function sanitizeJobForPersistence(job: WorkflowJob): WorkflowJob {
  const error = job.error !== undefined ? redactSchedulerText(job.error) : undefined;
  const message = job.status === 'error' && job.message !== undefined
    ? redactSchedulerText(job.message)
    : job.message;
  if (error === job.error && message === job.message) return job;
  return {
    ...job,
    ...(error !== undefined ? { error } : {}),
    ...(message !== undefined ? { message } : {}),
  };
}

function sanitizeResultForPersistence(value: unknown): unknown {
  if (!value || typeof value !== 'object' || !('job' in value)) return value;
  const nested = (value as { job?: unknown }).job;
  if (!nested || typeof nested !== 'object' || (nested as WorkflowJob).status !== 'error') return value;
  const sanitized = sanitizeJobForPersistence(nested as WorkflowJob);
  return sanitized === nested ? value : { ...value, job: sanitized };
}

function safeResultJson(value: unknown): string | null {
  if (value === undefined) return null;
  try {
    const serialized = JSON.stringify(sanitizeResultForPersistence(value));
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RESULT_JSON_BYTES) {
      return JSON.stringify({ truncated: true });
    }
    return serialized;
  } catch {
    return JSON.stringify({ unserializable: true });
  }
}

function mergeJobColumns(row: {
  status: WorkflowJob['status'];
  error_code: string | null;
  error_message: string | null;
  finished_at: Date | null;
  job_json: WorkflowJob;
}): WorkflowJob {
  return {
    ...row.job_json,
    status: row.status,
    ...(row.error_code !== null ? { errorCode: row.error_code as WorkflowJob['errorCode'] } : {}),
    ...(row.error_message !== null ? { error: row.error_message } : {}),
    ...(row.finished_at !== null ? { finishedAt: row.finished_at.toISOString() } : {}),
  };
}

export class PgJobScheduler implements JobSchedulerAdapter {
  private readonly pool: PgPool;
  private readonly workerId: string;
  private readonly globalQueueLimit: number;
  private readonly workspaceQueueLimit: number;
  private readonly leaseDurationSec: number;
  private readonly leaseRenewMs: number;
  private readonly pollIntervalMs: number;
  private readonly workflowHeartbeats = new Map<string, { timer: ReturnType<typeof setInterval>; workspaceId: string }>();
  private readonly workflowCancels = new Map<string, AbortController>();
  private readonly slotWaiters = new Map<'remote' | 'ffmpeg', Set<() => void>>();
  private closed = false;

  constructor(options: PgJobSchedulerOptions) {
    this.pool = options.pool;
    this.workerId = options.workerId ?? `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.globalQueueLimit = options.globalQueueLimit ?? 256;
    this.workspaceQueueLimit = options.workspaceQueueLimit ?? 32;
    this.leaseDurationSec = Math.max(5, options.leaseDurationSec ?? 45);
    this.leaseRenewMs = Math.max(100, options.leaseRenewMs ?? 15_000);
    this.pollIntervalMs = Math.max(50, options.pollIntervalMs ?? 1500);
  }

  private async tickWorkflowHeartbeat(workspaceId: string, jobId: string): Promise<void> {
    if (this.closed) {
      this.stopWorkflowHeartbeat(jobId);
      return;
    }
    const res = await this.pool.query<{ cancel_requested_at: Date | null }>(
      `UPDATE cloud_jobs
       SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
           started_at = COALESCE(started_at, now()),
           lease_until = clock_timestamp() + ($4::int * interval '1 second'),
           job_json = CASE WHEN status = 'queued' THEN job_json || '{"status":"running"}'::jsonb ELSE job_json END
       WHERE workspace_id = $1 AND id = $2 AND worker_id = $3 AND run_epoch = 0 AND status IN ('queued', 'running')
       RETURNING cancel_requested_at`,
      [workspaceId, jobId, this.workerId, this.leaseDurationSec],
    );
    if (res.rowCount !== 1) {
      this.workflowCancels.get(jobId)?.abort(new Error('Job cancelled or lease lost'));
      this.stopWorkflowHeartbeat(jobId);
      return;
    }
    if (res.rows[0]?.cancel_requested_at) {
      this.workflowCancels.get(jobId)?.abort(new Error('Job cancelled'));
      this.stopWorkflowHeartbeat(jobId);
    }
  }

  private startWorkflowHeartbeat(workspaceId: string, jobId: string): void {
    this.stopWorkflowHeartbeat(jobId);
    const timer = setInterval(() => {
      // fail-open: keep heartbeat loop alive or let next tick stop it on transient DB error.
      void this.tickWorkflowHeartbeat(workspaceId, jobId).catch(() => undefined);
    }, this.leaseRenewMs);
    timer.unref();
    this.workflowHeartbeats.set(jobId, { timer, workspaceId });
  }

  async checkWorkflowCancelled(scope: JobScope, jobId: string, controller: AbortController): Promise<boolean> {
    if (controller.signal.aborted) return true;
    const hb = this.workflowHeartbeats.get(jobId);
    if (hb) {
      await this.tickWorkflowHeartbeat(hb.workspaceId, jobId);
      if (controller.signal.aborted) return true;
      if (this.workflowHeartbeats.has(jobId)) return false;
    }
    const check = await this.pool.query<{ status: string; cancel_requested_at: Date | null }>(
      `SELECT status, cancel_requested_at FROM cloud_jobs WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
      [scope.tenantWorkspaceId, jobId],
    );
    const row = check.rows[0];
    if (!row || row.cancel_requested_at || row.status === 'cancelled' || row.status === 'waiting') {
      controller.abort(new Error('Job cancelled'));
      return true;
    }
    return false;
  }

  registerWorkflowCancel(jobId: string, controller: AbortController): () => void {
    this.workflowCancels.set(jobId, controller);
    return () => {
      if (this.workflowCancels.get(jobId) === controller) {
        this.workflowCancels.delete(jobId);
      }
    };
  }

  private stopWorkflowHeartbeat(jobId: string): void {
    const entry = this.workflowHeartbeats.get(jobId);
    if (entry) {
      clearInterval(entry.timer);
      this.workflowHeartbeats.delete(jobId);
    }
    this.workflowCancels.delete(jobId);
  }

  wakeWaiters(resourceClass?: 'remote' | 'ffmpeg'): void {
    const classes: Array<'remote' | 'ffmpeg'> = resourceClass ? [resourceClass] : ['remote', 'ffmpeg'];
    for (const rc of classes) {
      const waiters = this.slotWaiters.get(rc);
      if (!waiters) continue;
      for (const wake of waiters) wake();
    }
  }

  private async waitForSlot(resourceClass: 'remote' | 'ffmpeg', signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      let waiters = this.slotWaiters.get(resourceClass);
      if (!waiters) {
        waiters = new Set();
        this.slotWaiters.set(resourceClass, waiters);
      }
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        waiters!.delete(onWake);
      };
      const onWake = () => { cleanup(); resolve(); };
      const onAbort = () => { cleanup(); reject(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })); };
      const timer = setTimeout(onWake, this.pollIntervalMs);
      timer.unref();
      waiters.add(onWake);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async syncResourceLimits(limits: { ffmpeg: number; remote: number }): Promise<void> {
    const ffmpeg = Math.max(1, Math.trunc(limits.ffmpeg));
    const remote = Math.max(1, Math.trunc(limits.remote));
    await this.pool.query(
      `INSERT INTO resource_limits (resource_class, capacity)
       VALUES ('remote', $1), ('ffmpeg', $2)
       ON CONFLICT (resource_class) DO UPDATE SET capacity = EXCLUDED.capacity`,
      [remote, ffmpeg],
    );
    this.wakeWaiters();
  }

  close(): void {
    this.closed = true;
    for (const entry of this.workflowHeartbeats.values()) clearInterval(entry.timer);
    this.workflowHeartbeats.clear();
    this.workflowCancels.clear();
    this.wakeWaiters();
  }

  async hasQueueCapacity(scope: JobScope): Promise<boolean> {
    if (this.closed) return false;
    const res = await this.pool.query<{ global_cnt: string; ws_cnt: string }>(
      `SELECT
         count(*) FILTER (WHERE status IN ('queued', 'running') AND (lease_until IS NULL OR lease_until > clock_timestamp()))::text AS global_cnt,
         count(*) FILTER (WHERE status IN ('queued', 'running') AND (lease_until IS NULL OR lease_until > clock_timestamp()) AND workspace_id = $1)::text AS ws_cnt
       FROM cloud_jobs`,
      [scope.tenantWorkspaceId],
    );
    const globalCount = Number(res.rows[0]?.global_cnt ?? '0');
    const wsCount = Number(res.rows[0]?.ws_cnt ?? '0');
    return globalCount < this.globalQueueLimit && wsCount < this.workspaceQueueLimit;
  }

  async accept(
    scope: JobScope,
    job: WorkflowJob,
    submissionKey: string,
    requestDigest: string,
    spec: unknown,
  ): Promise<{ snapshot: JobSnapshot; created: boolean }> {
    const out = await withTransaction(this.pool, async (client) => {
      // Serialize capacity enforcement across concurrent fresh Idempotency-Key submissions.
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('opentv:cloud_jobs:accept_cap'))`);
      const existingRes = await client.query<{
        request_digest: string;
        status: WorkflowJob['status'];
        error_code: string | null;
        error_message: string | null;
        finished_at: Date | null;
        job_json: WorkflowJob;
        result_json: unknown;
      }>(
        `SELECT request_digest, status, error_code, error_message, finished_at, job_json, result_json
         FROM cloud_jobs
         WHERE workspace_id = $1 AND user_id = $2 AND submission_key = $3
         FOR UPDATE`,
        [scope.tenantWorkspaceId, scope.userId, submissionKey],
      );
      const existing = existingRes.rows[0];
      if (existing) {
        if (existing.request_digest !== requestDigest) {
          throw new IdempotencyConflictError();
        }
        return {
          snapshot: { job: mergeJobColumns(existing), result: existing.result_json ?? undefined },
          created: false,
        };
      }
      // Enforce queue limits inside accept() so fresh Idempotency-Key requests cannot bypass capacity.
      const capRes = await client.query<{ global_cnt: string; ws_cnt: string }>(
        `SELECT
           count(*) FILTER (WHERE status IN ('queued', 'running') AND (lease_until IS NULL OR lease_until > clock_timestamp()))::text AS global_cnt,
           count(*) FILTER (WHERE status IN ('queued', 'running') AND (lease_until IS NULL OR lease_until > clock_timestamp()) AND workspace_id = $1)::text AS ws_cnt
         FROM cloud_jobs`,
        [scope.tenantWorkspaceId],
      );
      if (
        Number(capRes.rows[0]?.global_cnt ?? '0') >= this.globalQueueLimit ||
        Number(capRes.rows[0]?.ws_cnt ?? '0') >= this.workspaceQueueLimit
      ) {
        throw new QueueCapacityError();
      }
      const resourceClass = job.kind === 'stitch' || job.kind === 'asset-upload' || job.kind === 'export' || job.kind === 'import'
        ? 'ffmpeg'
        : 'remote';
      const ins = await client.query<{ job_json: WorkflowJob }>(
        `INSERT INTO cloud_jobs (
           id, workspace_id, user_id, project_id, canvas_id, node_id, job_kind, resource_class,
           status, submission_key, request_digest, job_json, spec_json, worker_id, run_epoch, lease_until
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8,
           'queued', $9, $10, $11::jsonb, $12::jsonb, $13, 0,
           clock_timestamp() + ($14::int * interval '1 second')
         )
         ON CONFLICT (workspace_id, user_id, submission_key) DO NOTHING
         RETURNING job_json`,
        [
          job.id,
          scope.tenantWorkspaceId,
          scope.userId,
          job.projectId,
          job.canvasId || null,
          job.nodeId ?? null,
          job.kind,
          resourceClass,
          submissionKey,
          requestDigest,
          JSON.stringify(job),
          safeResultJson(spec) ?? '{}',
          this.workerId,
          this.leaseDurationSec,
        ],
      );
      if (ins.rows[0]) {
        return { snapshot: { job: ins.rows[0].job_json }, created: true };
      }
      const raced = await client.query<{
        request_digest: string;
        status: WorkflowJob['status'];
        error_code: string | null;
        error_message: string | null;
        finished_at: Date | null;
        job_json: WorkflowJob;
        result_json: unknown;
      }>(
        `SELECT request_digest, status, error_code, error_message, finished_at, job_json, result_json
         FROM cloud_jobs
         WHERE workspace_id = $1 AND user_id = $2 AND submission_key = $3`,
        [scope.tenantWorkspaceId, scope.userId, submissionKey],
      );
      const row = raced.rows[0];
      if (!row || row.request_digest !== requestDigest) throw new IdempotencyConflictError();
      return { snapshot: { job: mergeJobColumns(row), result: row.result_json ?? undefined }, created: false };
    });
    if (out.created && job.kind === 'workflow') {
      this.startWorkflowHeartbeat(scope.tenantWorkspaceId, job.id);
    }
    return out;
  }

  private async tryAcquireUnit(unitId: string, resourceClass: 'remote' | 'ffmpeg'): Promise<{ epoch: string } | undefined> {
    return withTransaction(this.pool, async (client) => {
      // Exact §9.2 lock order: lock resource_limits first, then both u and j to prevent AB-BA deadlock with cancel().
      await client.query('SELECT capacity FROM resource_limits WHERE resource_class = $1 FOR UPDATE', [resourceClass]);
      const picked = await client.query<{ id: string; job_id: string; epoch: string }>(
        `WITH candidate AS (
           SELECT u.id, u.job_id
           FROM work_units u
           JOIN workspaces w ON w.id = u.workspace_id
           JOIN cloud_jobs j ON j.workspace_id = u.workspace_id AND j.id = u.job_id
           JOIN users usr ON usr.id = j.user_id
           JOIN resource_limits r ON r.resource_class = u.resource_class
           WHERE u.resource_class = $1
             AND u.status = 'queued'
             AND u.id = $3
             AND w.status = 'active'
             AND usr.status = 'active'
             AND j.status IN ('queued', 'running')
             AND j.cancel_requested_at IS NULL
             AND j.worker_id = $2
             AND j.lease_until > clock_timestamp()
             AND (SELECT count(*) FROM work_units a
                  WHERE a.resource_class = $1 AND a.status = 'running' AND a.lease_until > clock_timestamp()) < r.capacity
             AND (SELECT count(*) FROM work_units b
                  WHERE b.resource_class = $1 AND b.workspace_id = u.workspace_id
                    AND b.status = 'running' AND b.lease_until > clock_timestamp())
                 < CASE WHEN $1 = 'ffmpeg' THEN w.max_ffmpeg_slots ELSE w.max_concurrent END
           ORDER BY u.priority ASC, u.created_at ASC, u.id ASC
           LIMIT 1
           FOR UPDATE OF u, j SKIP LOCKED
         )
         UPDATE work_units u
         SET status = 'running',
             worker_id = $2,
             epoch = epoch + 1,
             lease_until = clock_timestamp() + ($4::int * interval '1 second')
         FROM candidate c
         WHERE u.id = c.id AND u.status = 'queued'
         RETURNING u.id, u.job_id, u.epoch::text`,
        [resourceClass, this.workerId, unitId, this.leaseDurationSec],
      );
      const row = picked.rows[0];
      if (!row) return undefined;
      const upd = await client.query(
        `UPDATE cloud_jobs
         SET status = CASE WHEN status = 'queued' THEN 'running' ELSE status END,
             run_epoch = CASE WHEN job_kind = 'workflow' THEN run_epoch ELSE $3::bigint END,
             started_at = COALESCE(started_at, now()),
             lease_until = clock_timestamp() + ($4::int * interval '1 second'),
             job_json = job_json || jsonb_build_object('status', CASE WHEN status = 'queued' THEN 'running' ELSE status END)
         WHERE id = $1 AND worker_id = $2 AND status IN ('queued', 'running') AND cancel_requested_at IS NULL`,
        [row.job_id, this.workerId, row.epoch, this.leaseDurationSec],
      );
      if (upd.rowCount !== 1) throw new Error('Failed to transition parent job to running');
      return { epoch: row.epoch };
    }, 'READ COMMITTED');
  }

  private async countAhead(unitId: string, resourceClass: 'remote' | 'ffmpeg'): Promise<number> {
    const res = await this.pool.query<{ ahead: string }>(
      `SELECT count(*)::text AS ahead
       FROM work_units q
       JOIN cloud_jobs j ON j.workspace_id = q.workspace_id AND j.id = q.job_id
       JOIN work_units me ON me.id = $1
       WHERE q.resource_class = $2
         AND q.status = 'queued'
         AND j.status IN ('queued', 'running')
         AND j.cancel_requested_at IS NULL
         AND (q.priority < me.priority
              OR (q.priority = me.priority AND q.created_at < me.created_at)
              OR (q.priority = me.priority AND q.created_at = me.created_at AND q.id < me.id))`,
      [unitId, resourceClass],
    );
    return Number(res.rows[0]?.ahead ?? '0');
  }

  async enqueueAndAcquire(input: {
    scope: JobScope;
    job: WorkflowJob;
    unitId: string;
    resourceClass: 'remote' | 'ffmpeg';
    signal: AbortSignal;
    onQueuePosition: (aheadCount: number) => void;
  }): Promise<JobLeaseHandle> {
    input.signal.throwIfAborted();
    await this.pool.query(
      `INSERT INTO work_units (id, workspace_id, job_id, resource_class, status, worker_id)
       VALUES ($1, $2, $3, $4, 'queued', $5)
       ON CONFLICT (id) DO NOTHING`,
      [input.unitId, input.scope.tenantWorkspaceId, input.job.id, input.resourceClass, this.workerId],
    );

    let acquired: { epoch: string } | undefined;
    // Renew parent cloud_jobs lease while waiting in queue so >45s waits never expire.
    const waitRenewTimer = setInterval(() => {
      if (acquired || this.closed) return;
      void this.pool.query(
        `UPDATE cloud_jobs
         SET lease_until = clock_timestamp() + ($4::int * interval '1 second')
         WHERE workspace_id = $1 AND id = $2 AND worker_id = $3 AND status IN ('queued', 'running') AND cancel_requested_at IS NULL`,
        [input.scope.tenantWorkspaceId, input.job.id, this.workerId, this.leaseDurationSec],
      // fail-open: next poll iteration observes cancellation or expired job status.
      ).catch(() => undefined);
    }, this.leaseRenewMs);
    waitRenewTimer.unref();

    try {
      while (!acquired) {
        if (this.closed) throw new Error('Scheduler closed');
        input.signal.throwIfAborted();
        const jobState = await this.pool.query<{ cancel_requested_at: Date | null; status: string }>(
          `SELECT cancel_requested_at, status FROM cloud_jobs WHERE workspace_id = $1 AND id = $2 LIMIT 1`,
          [input.scope.tenantWorkspaceId, input.job.id],
        );
        const j = jobState.rows[0];
        if (!j || j.cancel_requested_at || (j.status !== 'queued' && j.status !== 'running')) {
          const err = new Error('Job cancelled or terminated while queued');
          err.name = 'AbortError';
          throw err;
        }
        acquired = await this.tryAcquireUnit(input.unitId, input.resourceClass);
        if (!acquired) {
          input.onQueuePosition(await this.countAhead(input.unitId, input.resourceClass));
          await this.waitForSlot(input.resourceClass, input.signal);
        }
      }
    } catch (error) {
      await this.pool.query(
        `UPDATE work_units SET status = 'cancelled', lease_until = NULL WHERE id = $1 AND status = 'queued'`,
        [input.unitId],
      // fail-open: preserve original abort/error while releasing abandoned queued unit best-effort.
      ).catch(() => undefined);
      throw error;
    } finally {
      clearInterval(waitRenewTimer);
    }

    const epoch = acquired.epoch;
    const leaseController = new AbortController();
    let dbReleased = false;
    const isWorkflow = input.job.kind === 'workflow';
    const renewTimer = setInterval(() => {
      if (dbReleased) return;
      void (async () => {
        const res = await this.pool.query<{ cancel_requested_at: Date | null }>(
          `UPDATE work_units u
           SET lease_until = clock_timestamp() + ($4::int * interval '1 second')
           FROM cloud_jobs j
           WHERE u.id = $1 AND u.worker_id = $2 AND u.epoch = $3::bigint AND u.status = 'running'
             AND j.id = u.job_id AND j.workspace_id = u.workspace_id AND j.worker_id = $2
             AND j.status = 'running' AND ($5::boolean OR j.run_epoch = $3::bigint) AND j.cancel_requested_at IS NULL
           RETURNING j.cancel_requested_at`,
          [input.unitId, this.workerId, epoch, this.leaseDurationSec, isWorkflow],
        );
        if (res.rowCount !== 1 || res.rows[0]?.cancel_requested_at) {
          leaseController.abort();
          return;
        }
        const jUpd = await this.pool.query(
          `UPDATE cloud_jobs
           SET lease_until = clock_timestamp() + ($4::int * interval '1 second')
           WHERE id = $1 AND worker_id = $2 AND ($5::boolean OR run_epoch = $3::bigint) AND status = 'running'`,
          [input.job.id, this.workerId, epoch, this.leaseDurationSec, isWorkflow],
        );
        if (jUpd.rowCount !== 1) leaseController.abort();
      })().catch(() => {
        leaseController.abort();
      });
    }, this.leaseRenewMs);
    renewTimer.unref();

    const releaseUnit = async (nextStatus: 'done' | 'detached' | 'failed') => {
      clearInterval(renewTimer);
      if (dbReleased) return;
      await withTransaction(this.pool, async (client) => {
        await client.query(
          `UPDATE work_units
           SET status = $4, lease_until = NULL
           WHERE id = $1 AND worker_id = $2 AND epoch = $3::bigint AND status = 'running'`,
          [input.unitId, this.workerId, epoch, nextStatus],
        );
        await client.query('SELECT pg_notify($1, $2)', ['cloud_job_freed', input.resourceClass]);
      });
      // Mark released only after PG commits so finally releaseDetached() can retry transient failures.
      dbReleased = true;
      this.wakeWaiters(input.resourceClass);
    };

    return {
      epoch,
      signal: leaseController.signal,
      releaseCompleted: async () => releaseUnit('done'),
      // Decouple execution slot from charge_operations hold when entering waiting/unknown.
      releaseDetached: async () => releaseUnit('detached'),
      releaseFailed: async () => releaseUnit('failed'),
    };
  }

  async finish(scope: JobScope, runEpoch: string, snapshot: JobSnapshot): Promise<boolean> {
    const persistedJob = sanitizeJobForPersistence(snapshot.job);
    const res = await this.pool.query(
      `UPDATE cloud_jobs
       SET status = $4,
           job_json = $5::jsonb,
           result_json = $6::jsonb,
           error_code = $7,
           error_message = $8,
           finished_at = COALESCE($9::timestamptz, now()),
           lease_until = NULL
       WHERE workspace_id = $1 AND id = $2 AND worker_id = $10 AND run_epoch = $3::bigint
         AND status IN ('queued', 'running')`,
      [
        scope.tenantWorkspaceId,
        persistedJob.id,
        runEpoch,
        persistedJob.status,
        JSON.stringify(persistedJob),
        safeResultJson(snapshot.result),
        persistedJob.errorCode ?? null,
        persistedJob.error?.slice(0, 500) ?? null,
        persistedJob.finishedAt ?? null,
        this.workerId,
      ],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  async finishAccepted(scope: JobScope, jobId: string, snapshot: JobSnapshot): Promise<boolean> {
    this.stopWorkflowHeartbeat(jobId);
    const persistedJob = sanitizeJobForPersistence(snapshot.job);
    const res = await this.pool.query(
      `UPDATE cloud_jobs
       SET status = $3,
           job_json = $4::jsonb,
           result_json = $5::jsonb,
           error_code = $6,
           error_message = $7,
           finished_at = COALESCE($8::timestamptz, now()),
           lease_until = NULL
       WHERE workspace_id = $1 AND id = $2 AND worker_id = $9 AND status IN ('queued', 'running') AND run_epoch = 0`,
      [
        scope.tenantWorkspaceId,
        jobId,
        persistedJob.status,
        JSON.stringify(persistedJob),
        safeResultJson(snapshot.result),
        persistedJob.errorCode ?? null,
        persistedJob.error?.slice(0, 500) ?? null,
        persistedJob.finishedAt ?? null,
        this.workerId,
      ],
    );
    return Boolean(res.rowCount && res.rowCount > 0);
  }

  async failAccepted(scope: JobScope, jobId: string, snapshot: JobSnapshot): Promise<boolean> {
    return this.finishAccepted(scope, jobId, snapshot);
  }

  async lookupPersistedJob(scope: JobScope, jobId: string): Promise<JobSnapshot | undefined> {
    const res = await this.pool.query<{
      user_id: string;
      job_kind: string;
      status: WorkflowJob['status'];
      error_code: string | null;
      error_message: string | null;
      finished_at: Date | null;
      job_json: WorkflowJob;
      result_json: unknown;
    }>(
      `SELECT user_id, job_kind, status, error_code, error_message, finished_at, job_json, result_json
       FROM cloud_jobs
       WHERE workspace_id = $1 AND id = $2
       LIMIT 1`,
      [scope.tenantWorkspaceId, jobId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    if (PRIVATE_JOB_KINDS.has(row.job_kind) && row.user_id !== scope.userId) return undefined;
    return { job: mergeJobColumns(row), result: row.result_json ?? undefined };
  }

  async cancel(scope: JobScope, jobId: string): Promise<{ ok: boolean; job: WorkflowJob }> {
    const out = await withTransaction(this.pool, async (client) => {
      const existingRes = await client.query<{
        user_id: string;
        job_kind: string;
        status: WorkflowJob['status'];
        error_code: string | null;
        error_message: string | null;
        finished_at: Date | null;
        job_json: WorkflowJob;
      }>(
        `SELECT user_id, job_kind, status, error_code, error_message, finished_at, job_json
         FROM cloud_jobs WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [scope.tenantWorkspaceId, jobId],
      );
      const row = existingRes.rows[0];
      if (!row || (PRIVATE_JOB_KINDS.has(row.job_kind) && row.user_id !== scope.userId)) {
        throw new Error('Job not found');
      }
      const currentJob = mergeJobColumns(row);
      if (row.status === 'completed' || row.status === 'error' || row.status === 'cancelled') {
        return { ok: false, job: currentJob, freed: [] as Array<'remote' | 'ffmpeg'> };
      }
      await client.query(
        `UPDATE cloud_jobs SET cancel_requested_at = COALESCE(cancel_requested_at, now())
         WHERE workspace_id = $1 AND id = $2`,
        [scope.tenantWorkspaceId, jobId],
      );
      const cancelledUnits = await client.query<{ resource_class: string }>(
        `UPDATE work_units SET status = 'cancelled', lease_until = NULL
         WHERE workspace_id = $1 AND job_id = $2 AND status = 'queued'
         RETURNING resource_class`,
        [scope.tenantWorkspaceId, jobId],
      );
      const nextJob: WorkflowJob = row.status === 'queued'
        ? { ...currentJob, status: 'cancelled', finishedAt: new Date().toISOString(), queueReason: undefined, queueAhead: undefined }
        : currentJob;
      if (row.status === 'queued') {
        await client.query(
          `UPDATE cloud_jobs SET status = 'cancelled', job_json = $3::jsonb, finished_at = now(), lease_until = NULL
           WHERE workspace_id = $1 AND id = $2`,
          [scope.tenantWorkspaceId, jobId, JSON.stringify(nextJob)],
        );
      }
      const freed: Array<'remote' | 'ffmpeg'> = [];
      for (const u of cancelledUnits.rows) {
        const rc = u.resource_class === 'ffmpeg' ? 'ffmpeg' : 'remote';
        freed.push(rc);
        await client.query('SELECT pg_notify($1, $2)', ['cloud_job_freed', rc]);
      }
      return { ok: true, job: nextJob, freed };
    });
    if (out.ok) {
      this.workflowCancels.get(jobId)?.abort(new Error('Job cancelled'));
      this.stopWorkflowHeartbeat(jobId);
    }
    for (const rc of new Set(out.freed)) this.wakeWaiters(rc);
    return { ok: out.ok, job: out.job };
  }

  /**
   * Release expired work-unit leases, bump run_epoch on orphaned jobs, and cancel orphaned queued units.
   * Never auto-refunds charge_operations that may have dispatched upstream.
   */
  async recoverOrphans(): Promise<{ detachedUnits: number; cancelledQueuedUnits: number; expiredJobs: number; unverifiedCharges: number }> {
    return withTransaction(this.pool, async (client) => {
      const detached = await client.query<{ resource_class: string }>(
        `UPDATE work_units
         SET status = 'detached', lease_until = NULL
         WHERE status = 'running' AND lease_until <= clock_timestamp()
         RETURNING resource_class`,
      );
      const expired = await client.query<{ id: string }>(
        `UPDATE cloud_jobs
         SET run_epoch = run_epoch + 1,
             worker_id = NULL,
             lease_until = NULL,
             status = CASE WHEN status = 'running' THEN 'waiting' ELSE 'error' END,
             error_code = CASE WHEN status = 'queued' THEN 'INPUT_UNAVAILABLE' ELSE error_code END,
             error_message = CASE WHEN status = 'queued' THEN 'Queued job lost before dispatch; please retry' ELSE error_message END,
             finished_at = CASE WHEN status = 'queued' THEN now() ELSE finished_at END,
             job_json = job_json || jsonb_build_object(
               'status', CASE WHEN status = 'running' THEN 'waiting' ELSE 'error' END,
               'queueReason', NULL,
               'queueAhead', NULL,
               'errorCode', CASE WHEN status = 'queued' THEN 'INPUT_UNAVAILABLE' ELSE error_code END,
               'error', CASE WHEN status = 'queued' THEN 'Queued job lost before dispatch; please retry' ELSE error_message END,
               'finishedAt', CASE WHEN status = 'queued' THEN to_jsonb(now()) ELSE job_json->'finishedAt' END
             )
         WHERE status IN ('queued', 'running') AND lease_until <= clock_timestamp()
         RETURNING id`,
      );
      const cancelledQueued = await client.query<{ id: string }>(
        `UPDATE work_units u
         SET status = 'cancelled', lease_until = NULL
         FROM cloud_jobs j
         WHERE u.status = 'queued'
           AND j.workspace_id = u.workspace_id
           AND j.id = u.job_id
           AND j.status NOT IN ('queued', 'running')
         RETURNING u.id`,
      );
      const openCharges = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt FROM charge_operations WHERE state IN ('dispatching', 'pending', 'unknown')`,
      );
      for (const rc of new Set(detached.rows.map((r) => r.resource_class))) {
        await client.query('SELECT pg_notify($1, $2)', ['cloud_job_freed', rc]);
      }
      return {
        detachedUnits: detached.rows.length,
        cancelledQueuedUnits: cancelledQueued.rows.length,
        expiredJobs: expired.rows.length,
        unverifiedCharges: Number(openCharges.rows[0]?.cnt ?? '0'),
      };
    });
  }
}

export async function startOrphanRecoveryLoop(input: {
  scheduler: PgJobScheduler;
  logger: CloudLogger;
  isDraining: () => boolean;
  intervalMs?: number;
}): Promise<{ stop: () => Promise<void> }> {
  let stopped = false;
  let active: Promise<void> | undefined;
  const runOnce = (): Promise<void> => {
    if (stopped || input.isDraining() || active) return active ?? Promise.resolve();
    active = input.scheduler.recoverOrphans()
      .then(() => undefined)
      .catch((error: unknown) => {
        const errorCategory = error instanceof Error ? error.name : 'orphan_recovery_failed';
        input.logger.warn({ event: 'ORPHAN_RECOVERY_FAILED', errorCategory });
      })
      .finally(() => { active = undefined; });
    return active;
  };
  await runOnce();
  const intervalMs = Math.max(10, input.intervalMs ?? DEFAULT_ORPHAN_RECOVERY_INTERVAL_MS);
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
