import { BRAND } from '../../shared/brand.ts';
import { projectArchiveExtension } from '../../shared/asset-drop.ts';
import { eventBus } from '../events.ts';
import { withJobSignal } from '../child-processes.ts';
import { ArchiveTooLarge } from '../projects/archive-errors.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { JobLeaseHandle, JobSchedulerAdapter, JobScope, JobSnapshot } from '../cloud-contracts.ts';
import { once } from 'node:events';
import { createReadStream, createWriteStream, type ReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, rmdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Context } from 'hono';
import { AgentImportError } from '../agents/turn-policy.ts';
import { AgentTurnError } from '../agents/turn-error.ts';
import { AgentTurnNotSavedError, SessionCanvasMismatchError, SessionProviderMismatchError, StaleAgentSelectionError, TurnInProgressError } from '../agents/runtime.ts';
import { AgentSettingsConflict } from '../agents/turn-decisions.ts';
import { MissingArchiveAssetsError } from '../projects/archive-errors.ts';
import { CanvasRevisionConflictError } from '../projects/store.ts';
import { assetResponse } from '../asset-response.ts';
import { redactUnhandledErrorMessage } from '../asset-range.ts';
import type { WorkflowJob } from '../../shared/types.ts';
import { MissingArkCredentialsError, MissingProviderCredentialsError, ModelUnavailableError, NoAccountModelError } from '../providers/store.ts';
import { OpenDesignMediaError, WorkspaceUnavailableError } from '../providers/opendesign.ts';
import { ProviderRequestError, VideoPendingError, VideoRecoveryAccessError } from '../providers/errors.ts';
import { LinkError } from '../providers/link.ts';
import { NodeValidationError, type JobRetention, type WorkflowExecutor } from './executor.ts';
import { withCloudJobScheduler } from './cloud-lease.ts';
import { installRunNodeErrorPersistence } from './preflight-node-error.ts';

// Keep the public error details identical for ?wait=1 and polled jobs.
export function operationFailure(error: unknown): ({ status: 400 | 401 | 402 | 403 | 409 | 413 | 429 } & Record<string, unknown>) | undefined {
  if (error instanceof ArchiveTooLarge) return { status: 413, code: 'upload_too_large' };
  if (error instanceof VideoPendingError) {
    return {
      status: 409, code: 'video_pending', taskId: error.taskId, timedOut: error.timedOut,
      ...(error.inputsChanged ? { inputsChanged: true, orderId: error.orderId, nodeId: error.nodeId } : {}),
    };
  }
  if (error instanceof VideoRecoveryAccessError) return { status: error.status, code: 'video_recovery_access' };
  if (error instanceof ProviderRequestError && error.code) {
    const status = error.status === 401 || error.status === 402 || error.status === 403 || error.status === 409
      ? error.status
      : 400;
    return {
      status,
      code: error.code,
      providerId: error.providerId,
      providerKind: error.providerKind,
      ...(error.taskId ? { taskId: error.taskId } : {}),
    };
  }
  if (error instanceof AgentTurnNotSavedError) return { status: 409, code: 'agent_turn_not_saved' };
  if (error instanceof AgentSettingsConflict) return { status: 409, code: 'agent_settings_conflict' };
  if (error instanceof StaleAgentSelectionError) return { status: 409, code: 'stale_agent_selection' };
  if (error instanceof MissingArchiveAssetsError) {
    return { status: 409, code: 'missing_archive_assets', missingAssets: error.missingAssets };
  }
  if (error instanceof CanvasRevisionConflictError) {
    return {
      status: 409, code: error.code,
      expectedRevision: error.expectedRevision, currentRevision: error.currentRevision,
    };
  }
  if (error instanceof SessionCanvasMismatchError) {
    return {
      status: 409, code: error.code, sessionId: error.sessionId,
      sessionCanvasId: error.sessionCanvasId, requestedCanvasId: error.requestedCanvasId,
    };
  }
  if (error instanceof SessionProviderMismatchError) return { status: 409, code: 'session_provider_mismatch' };
  if (error instanceof TurnInProgressError) return { status: 409 };
  if (error instanceof AgentImportError) return { status: 400, code: 'invalid_agent_import' };
  if (error instanceof AgentTurnError && (error.billing || error.linkStatus)) {
    const status = error.billing?.code === 'insufficient_balance' ? 402 : error.linkStatus === 403 ? 403 : 400;
    if (status === 403 && !error.billing) return { status, code: 'link_forbidden' };
    return { status, billing: error.billing };
  }
  if (error instanceof NodeValidationError) {
    return { status: 400, code: 'node_validation_error', ...(error.code ? { reason: error.code } : {}) };
  }
  if (error instanceof WorkspaceUnavailableError) return { status: 409, code: error.code };
  if (error instanceof MissingProviderCredentialsError) {
    return { status: 400, code: 'missing_provider_credentials',
      ...(error instanceof MissingArkCredentialsError && { providerId: 'volcengine-ark' }) };
  }
  if (error instanceof ModelUnavailableError) {
    return { status: 400, code: 'model_unavailable', modelId: error.modelId };
  }
  if (error instanceof NoAccountModelError) {
    return {
      status: 400,
      code: 'no_account_model_for_modality',
      modality: error.modality,
      ...(error.providerId ? { providerId: error.providerId } : {}),
      ...(error.providerName ? { providerName: error.providerName } : {}),
      ...(error.providerDisabled ? { providerDisabled: true } : {}),
    };
  }
  if (error instanceof LinkError) {
    if (error.status === 403 && !error.billing) return { status: 403, code: 'link_forbidden' };
    const status = error.billing?.code === 'insufficient_balance' ? 402 : error.status === 403 ? 403 : 400;
    return { status, billing: error.billing };
  }
  if (error instanceof OpenDesignMediaError) {
    if (error.status === 429) return { status: 429, code: error.limitCode };
    if (error.billing) {
      return { status: error.billing.code === 'tier_limit_exceeded' ? 403 : 402, billing: error.billing };
    }
    if (error.authExpired) return { status: 401, authExpired: true };
  }
}

export interface JobLimits extends JobRetention {
  concurrency?: number;
  resultBytes?: number;
  archiveBytes?: number;
  archiveCount?: number;
  tempRoot?: string;
  scheduler?: JobSchedulerAdapter;
  getJobScope?: (request: Request, projectId: string) => JobScope | undefined;
}

interface Operation {
  jobId?: string;
  signal: AbortSignal;
  progress: (percent: number, message: string, cancellable?: boolean) => void;
}

type Submission = Pick<WorkflowJob, 'kind' | 'message' | 'cancellable'> &
  Partial<Pick<WorkflowJob, 'projectId' | 'canvasId' | 'nodeId'>>;
type Archive = { projectId: string; directory: string; filename: string; size: number };
const filePath = (directory: string) => path.join(directory, 'bundle.zip');

function redactJobErrorMessage(raw: string): string {
  return redactUnhandledErrorMessage(raw)
    .replace(/(?:^|(?<=[\s'"(=,:]))\/(?:data|opt|srv|mnt|etc|root|app|workspaces)\/[^\s'"`),;]+/g, '[redacted]');
}

async function discard(directory: string) {
  await rm(filePath(directory), { force: true });
  await rmdir(directory);
}

// Do not remove another running sidecar's exports. The old directory format
// had no process ID, so only reclaim those after the previous retention window.
export async function cleanAbandonedExports(root = tmpdir()) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const match = /^opentv-export-(?:(\d+)-)?[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const directory = path.join(root, entry.name);
    try {
      if (match[1]) {
        try {
          process.kill(Number(match[1]), 0);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
        }
      } else if (Date.now() - (await stat(directory)).mtimeMs < 900_000) continue;
      await discard(directory);
    } catch {
      // fail-open: another sidecar may already have reclaimed the same export directory.
    }
  }
}

export function archiveDisposition(filename: string, projectId: string) {
  const safeFilename = filename.toWellFormed();
  const suffix = projectArchiveExtension(safeFilename);
  const ext = suffix ?? BRAND.internal.primaryArchiveExt;
  const asciiStem =
    safeFilename
      .slice(0, safeFilename.length - (suffix?.length ?? 0))
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '') || projectId;
  const asciiFilename = `${asciiStem}${ext}`;
  const encodedFilename = encodeURIComponent(safeFilename).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFilename}"; filename*=UTF-8''${encodedFilename}`;
}

export function downloadUrl(prefix: string, projectId: string, id: string) {
  return `${prefix}/jobs/${encodeURIComponent(id)}/download?projectId=${encodeURIComponent(projectId)}`;
}

function byteRange(header: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1;
  if (start <= end && start < size) return { start, end };
}

// Only an individual, project-scoped read exposes results. The executor owns
// terminal retention for every caller, including MCP, child jobs and wait=1.
export class HttpJobs {
  private executor: WorkflowExecutor;
  private limits: JobLimits;
  private results = new Map<string, { result: unknown; size: number }>();
  private owners = new Map<string, string>();
  private archives = new Map<string, Archive>();
  private active = new Set<AbortController>();
  private activeNodes = new Set<AbortController>();
  private archiveBytes = 0;
  private downloads = new Set<ReadStream>();
  private deleting = new Set<Promise<void>>();
  private closed = false;

  constructor(executor: WorkflowExecutor, limits: JobLimits = {}) {
    installRunNodeErrorPersistence();
    this.executor = executor;
    this.limits = limits;
    executor.onForget = id => {
      this.results.delete(id);
      this.owners.delete(id);
      const archive = this.archives.get(id);
      if (!archive) return;
      this.archives.delete(id);
      this.archiveBytes -= archive.size;
      // fail-open: best-effort archive temp directory cleanup after job eviction.
      const deletion = discard(archive.directory).catch(() => {}).finally(() => this.deleting.delete(deletion));
      this.deleting.add(deletion);
    };
  }

  get idleForUpdate() {
    return this.active.size === 0 &&
      !this.executor.listJobs().some(job => job.status === 'queued' || job.status === 'running');
  }

  result(job: WorkflowJob, prefix: string) {
    // The same job can be polled through either public mount.
    const archive = this.archives.get(job.id);
    if (archive && job.status === 'completed') {
      return { filename: archive.filename, downloadUrl: downloadUrl(prefix, archive.projectId, job.id) };
    }
    return this.results.get(job.id)?.result;
  }

  private save(job: WorkflowJob, result: unknown, optional = false) {
    const limit = this.limits.resultBytes ?? 64 * 1024 * 1024;
    const size = Buffer.byteLength(JSON.stringify(result));
    if (size > limit) {
      if (optional) return;
      throw new Error('Job result exceeds storage limit');
    }
    let used = size;
    for (const entry of this.results.values()) used += entry.size;
    for (const [id, entry] of this.results) {
      if (used <= limit) break;
      used -= entry.size;
      this.executor.forgetJob(id);
    }
    this.results.set(job.id, { result, size });
  }

  private hasCapacityFor(kind: WorkflowJob['kind']): boolean {
    if (this.closed) return false;
    if (this.limits.concurrency !== undefined) {
      return this.active.size < this.limits.concurrency;
    }
    if (kind === 'node') {
      return this.activeNodes.size < 24 && this.active.size < 32;
    }
    const nonNodeActive = this.active.size - this.activeNodes.size;
    return nonNodeActive < 8 && this.active.size < 32;
  }

  async lookupPersistedJob(scope: JobScope, jobId: string): Promise<JobSnapshot | undefined> {
    if (!this.limits.scheduler) return undefined;
    return this.limits.scheduler.lookupPersistedJob(scope, jobId);
  }

  async cancelPersistedJob(scope: JobScope, jobId: string): Promise<{ ok: boolean; job: WorkflowJob } | undefined> {
    if (!this.limits.scheduler) return undefined;
    return this.limits.scheduler.cancel(scope, jobId);
  }

  isOwnedBy(jobId: string, userId: string | undefined): boolean {
    const owner = this.owners.get(jobId)?.trim();
    const caller = userId?.trim();
    return Boolean(owner && caller && owner === caller);
  }

  async run(
    c: Context, { dispose, exportOptions, requestPayload, ...spec }: Submission & { exportOptions?: object; requestPayload?: unknown; dispose?: () => Promise<void> }, work: (operation: Operation) => Promise<unknown>, status: 200 | 201 = 200,
    prepareReceipt?: (signal: AbortSignal) => Promise<{ sessionId: string; messageId?: string }>,
  ) {
    const scheduler = this.limits.scheduler;
    if (scheduler && c.req.query('wait') === '1') {
      await dispose?.();
      return c.json({ error: 'cloud_async_required', code: 'cloud_async_required' }, 400);
    }
    const scopeProjectId = spec.projectId ?? randomUUID();
    const rawIdemKey = scheduler ? c.req.header('idempotency-key')?.trim() : undefined;
    const jobScope = scheduler ? this.limits.getJobScope?.(c.req.raw, scopeProjectId) : undefined;
    if (scheduler) {
      if (this.closed || !jobScope) {
        await dispose?.();
        return c.json({ error: 'Job capacity reached' }, this.closed ? 503 : 401);
      }
      if (!rawIdemKey && !await scheduler.hasQueueCapacity(jobScope)) {
        await dispose?.();
        return c.json({ error: 'Job capacity reached', code: 'queue_capacity_reached' }, 429, { 'Retry-After': '2' });
      }
    } else if (!this.hasCapacityFor(spec.kind)) {
      await dispose?.();
      return c.json({ error: 'Job capacity reached' }, 429, { 'Retry-After': '2' });
    }
    const controller = new AbortController();
    this.active.add(controller);
    if (spec.kind === 'node') this.activeNodes.add(controller);
    if (c.req.query('wait') === '1') {
      // Synchronous exports do not submit a polled job. Report their lifetime
      // privately, without changing SSE or the response seen by legacy clients.
      const id = eventBus.onJobProgress && (spec.kind === 'stitch' || spec.kind === 'export') ? randomUUID() : undefined;
      const report = (status: WorkflowJob['status'], progress = 0) => {
        if (id) eventBus.onJobProgress?.({
          type: 'job:progress', timestamp: new Date().toISOString(),
          payload: { job: { id, status, progress } },
        });
      };
      try {
        report('running');
        const result = await withJobSignal(controller.signal, () => work({
          signal: controller.signal, progress: percent => report('running', percent),
        }));
        const response = result instanceof Response ? result : assetResponse(c, result, status);
        report(response.ok ? 'completed' : 'error');
        return response;
      } catch (error) {
        report(controller.signal.aborted ? 'cancelled' : 'error');
        throw error;
      } finally {
        this.active.delete(controller);
        this.activeNodes.delete(controller);
        await dispose?.();
      }
    }

    // Reserve capacity before starting a turn that needs an immediate SSE correlation ID.
    let receipt;
    try {
      if (prepareReceipt) receipt = await prepareReceipt(controller.signal);
    } catch (error) {
      this.active.delete(controller);
      this.activeNodes.delete(controller);
      await dispose?.();
      throw error;
    }
    const id = randomUUID();
    const draftJob: WorkflowJob = {
      // Imports have no project yet. Give them a private, unlisted scope.
      projectId: scopeProjectId, canvasId: '', cancellable: false, ...spec,
      id, startedAt: new Date().toISOString(), status: 'queued', progress: 0,
    };
    const ownerUserId = this.limits.getJobScope?.(c.req.raw, scopeProjectId)?.userId;
    if (scheduler && jobScope) {
      const submissionKey = rawIdemKey || `srv_${randomUUID()}`;
      const requestDigest = createHash('sha256').update(JSON.stringify([
        c.req.method, c.req.path, spec.kind, spec.projectId ?? '', spec.canvasId ?? '', spec.nodeId ?? '', exportOptions ?? null, requestPayload ?? null,
      ])).digest('hex');
      let accepted: { snapshot: JobSnapshot; created: boolean };
      try {
        accepted = await scheduler.accept(jobScope, draftJob, submissionKey, requestDigest, { kind: spec.kind, exportOptions, receipt });
      } catch (error) {
        this.active.delete(controller);
        this.activeNodes.delete(controller);
        await dispose?.();
        const status = error && typeof error === 'object' && 'status' in error ? (error as { status?: number }).status : undefined;
        if (status === 409) return c.json({ error: error instanceof Error ? error.message : 'Idempotency conflict', code: 'idempotency_conflict' }, 409);
        if (status === 429) return c.json({ error: error instanceof Error ? error.message : 'Job capacity reached', code: 'queue_capacity_reached' }, 429, { 'Retry-After': '2' });
        return c.json({ error: 'Job scheduler unavailable' }, 503);
      }
      if (!accepted.created) {
        this.active.delete(controller);
        this.activeNodes.delete(controller);
        await dispose?.();
        const replayReceipt = accepted.snapshot.result && typeof accepted.snapshot.result === 'object' && 'sessionId' in accepted.snapshot.result
          ? accepted.snapshot.result
          : undefined;
        return c.json({ jobId: accepted.snapshot.job.id, job: accepted.snapshot.job, ...replayReceipt }, 202, { 'Cache-Control': 'no-store' });
      }
      let queued: WorkflowJob;
      try { queued = this.executor.submitJob(accepted.snapshot.job, controller); }
      catch (error) {
        this.active.delete(controller); this.activeNodes.delete(controller);
        // fail-open: release accepted PG slot when local submit throws; preserve original submit error.
        await scheduler.failAccepted?.(jobScope, accepted.snapshot.job.id, { job: { ...accepted.snapshot.job, status: 'error', error: redactJobErrorMessage(error instanceof Error ? error.message : 'Failed to submit job'), finishedAt: new Date().toISOString() } }).catch(() => undefined);
        await dispose?.(); throw error;
      }
      this.owners.set(queued.id, jobScope.userId);
      // fail-open: best-effort disposal of request resources after background execution completes.
      setImmediate(() => void this.execute(queued, controller, work, exportOptions, { scope: jobScope, scheduler }).finally(() => dispose?.().catch(() => {})));
      return c.json({ jobId: queued.id, job: queued, ...receipt }, 202, { 'Cache-Control': 'no-store' });
    }
    let queued: WorkflowJob;
    try { queued = this.executor.submitJob(draftJob, controller); }
    catch (error) { this.active.delete(controller); this.activeNodes.delete(controller); await dispose?.(); throw error; }
    if (ownerUserId) this.owners.set(queued.id, ownerUserId);
    // fail-open: best-effort disposal of request resources after background execution completes.
    setImmediate(() => void this.execute(queued, controller, work, exportOptions).finally(() => dispose?.().catch(() => {})));
    return c.json({ jobId: id, job: queued, ...receipt }, 202, { 'Cache-Control': 'no-store' });
  }

  private async execute(
    queued: WorkflowJob,
    controller: AbortController,
    work: (operation: Operation) => Promise<unknown>,
    exportOptions?: object,
    scheduled?: { scope: JobScope; scheduler: JobSchedulerAdapter },
  ) {
    const { id } = queued;
    const progress: Operation['progress'] = (percent, message, cancellable = queued.cancellable) => {
      this.executor.reportProgress(id, percent, message, cancellable);
    };
    let lease: JobLeaseHandle | undefined;
    let unregisterWorkflowCancel: (() => void) | undefined;
    let leaseSettled = false;
    let persistedFinish = false;
    let finalJob: WorkflowJob | undefined;
    try {
      // Parent workflow DAG jobs must not occupy leaf work_units slots (spec §9.1.3).
      if (scheduled && queued.kind !== 'workflow') {
        const resourceClass: 'remote' | 'ffmpeg' = queued.kind === 'stitch' || queued.kind === 'asset-upload' || queued.kind === 'export' || queued.kind === 'import'
          ? 'ffmpeg'
          : 'remote';
        lease = await scheduled.scheduler.enqueueAndAcquire({
          scope: scheduled.scope,
          job: queued,
          unitId: `unit-${id}`,
          resourceClass,
          signal: controller.signal,
          onQueuePosition: (aheadCount) => this.executor.reportQueuePosition(id, aheadCount),
        });
      } else if (scheduled && queued.kind === 'workflow') {
        unregisterWorkflowCancel = scheduled.scheduler.registerWorkflowCancel?.(id, controller);
        await scheduled.scheduler.checkWorkflowCancelled?.(scheduled.scope, id, controller);
      }
      const runSignal = lease ? AbortSignal.any([controller.signal, lease.signal]) : controller.signal;
      runSignal.throwIfAborted();
      if (queued.kind !== 'node' && queued.kind !== 'workflow') {
        progress(1, queued.message ?? queued.kind);
      }
      const runWork = () => work({ jobId: id, signal: runSignal, progress });
      const value = await withJobSignal(runSignal, () => (
        scheduled && queued.kind === 'workflow'
          ? withCloudJobScheduler(
              { scheduler: scheduled.scheduler, scope: scheduled.scope, job: queued, signal: runSignal, holdsLease: false },
              runWork,
            )
          : runWork()
      ));
      runSignal.throwIfAborted();
      const job = this.executor.settledJob(id) ?? queued;
      const completed: WorkflowJob = {
        ...job, status: 'completed', progress: 100, message: '已完成', finishedAt: new Date().toISOString(),
      };
      if (value && typeof value === 'object' && 'job' in value) {
        const returned = value.job as WorkflowJob;
        if (returned.status === 'error') {
          completed.status = 'error';
          completed.progress = returned.progress;
          completed.error = returned.error !== undefined ? redactJobErrorMessage(returned.error) : undefined;
          completed.errorCode = returned.errorCode;
          completed.message = returned.message !== undefined ? redactJobErrorMessage(returned.message) : returned.message;
        } else {
          completed.message = returned.message;
        }
        completed.totalCostUsd = returned.totalCostUsd;
        value.job = completed;
      }
      this.save(job, value);
      finalJob = completed;
      if (scheduled) {
        if (lease) {
          // fail-open: isolate scheduler finish error so completed work is never downgraded to error.
          await scheduled.scheduler.finish(scheduled.scope, lease.epoch, { job: completed, result: value }).then(() => { persistedFinish = true; }).catch(() => undefined);
          const release = completed.status === 'error'
            ? lease.releaseFailed(completed.errorCode, completed.error ?? completed.message ?? 'Job failed')
            : lease.releaseCompleted(value);
          // fail-open: isolate release error so completed work stays completed.
          await release.then(() => { leaseSettled = true; }).catch(() => undefined);
        } else if (scheduled.scheduler.finishAccepted) {
          // fail-open: isolate scheduler finishAccepted error so completed workflow stays completed.
          await scheduled.scheduler.finishAccepted(scheduled.scope, id, { job: completed, result: value }).then(() => { persistedFinish = true; }).catch(() => undefined);
        } else if (completed.status === 'error') {
          // fail-open: fallback when adapter only implements failAccepted for lease-less jobs.
          await scheduled.scheduler.failAccepted?.(scheduled.scope, id, { job: completed, result: value }).then(() => { persistedFinish = true; }).catch(() => undefined);
        }
      }
    } catch (error) {
      const aborted = controller.signal.aborted || Boolean(lease?.signal.aborted);
      const rawMessage = error instanceof Error ? error.message : String(error);
      const failure = operationFailure(error);
      const savedFailure = failure || exportOptions ? { ...failure, ...(exportOptions && { exportOptions }) } : undefined;
      if (savedFailure) this.save(queued, savedFailure, true);
      const pending = error instanceof VideoPendingError && !aborted;
      const message = pending ? rawMessage : redactJobErrorMessage(rawMessage);
      finalJob = {
        ...(this.executor.settledJob(id) ?? queued), status: aborted ? 'cancelled' : pending ? 'waiting' : 'error',
        queueReason: undefined, queueAhead: undefined, ...(pending ? { progress: 100 } : {}),
        message, error: error instanceof VideoPendingError ? undefined : message, finishedAt: new Date().toISOString(),
      };
      if (scheduled) {
        if (lease) {
          if (!persistedFinish) {
            // fail-open: best-effort terminal state write before local executor finalization.
            await scheduled.scheduler.finish(scheduled.scope, lease.epoch, { job: finalJob, result: savedFailure }).then(() => { persistedFinish = true; }).catch(() => undefined);
          }
          const release = pending
            ? lease.releaseDetached()
            : lease.releaseFailed(typeof failure?.code === 'string' ? failure.code : undefined, message);
          // fail-open: best-effort lease release; finally runs releaseDetached fallback if needed.
          await release.then(() => { leaseSettled = true; }).catch(() => undefined);
        } else if (!persistedFinish) {
          const finalize = queued.kind === 'workflow' && scheduled.scheduler.finishAccepted
            ? scheduled.scheduler.finishAccepted
            : (scheduled.scheduler.failAccepted ?? scheduled.scheduler.finishAccepted);
          // fail-open: close accepted job row if enqueueAndAcquire rejected or parent workflow failed without a lease.
          await finalize?.call(scheduled.scheduler, scheduled.scope, id, { job: finalJob, result: savedFailure }).then(() => { persistedFinish = true; }).catch(() => undefined);
        }
      }
    } finally {
      unregisterWorkflowCancel?.();
      if (scheduled && lease && !leaseSettled) {
        // fail-open: guarantee concurrency slot release if release threw earlier.
        await lease.releaseDetached().catch(() => undefined);
      }
      if (finalJob) this.executor.finishJob(finalJob);
      this.active.delete(controller);
      this.activeNodes.delete(controller);
      if (this.closed) this.executor.forgetJob(id);
    }
  }

  async archive(id: string, projectId: string, filename: string, stream: NodeJS.ReadableStream, signal: AbortSignal) {
    const directory = await mkdtemp(path.join(this.limits.tempRoot ?? tmpdir(), `opentv-export-${process.pid}-`));
    const limit = this.limits.archiveBytes ?? 2 * 1024 ** 3;
    let size = 0;
    // Charge chunks before writing so concurrent exports also share the quota.
    const reserve = (bytes: number) => {
      for (const oldId of this.archives.keys()) {
        if (this.archiveBytes + bytes <= limit) break;
        this.executor.forgetJob(oldId);
      }
      if (this.archiveBytes + bytes > limit) return false;
      size += bytes;
      this.archiveBytes += bytes;
      return true;
    };
    try {
      await pipeline(stream, new Transform({
        transform(chunk, _encoding, done) {
          done(reserve(chunk.length) ? null : new Error('Archive exceeds storage limit'), chunk);
        },
      }), createWriteStream(filePath(directory), { flags: 'wx', mode: 0o600 }), { signal });
      signal.throwIfAborted();
      while (this.archives.size >= Math.max(1, this.limits.archiveCount ?? 8)) {
        this.executor.forgetJob(this.archives.keys().next().value!);
      }
      this.archives.set(id, { directory, filename, projectId, size });
      return { filename };
    } catch (error) {
      this.archiveBytes -= size;
      // fail-open: preserve primary archive error during best-effort temp directory cleanup.
      await discard(directory).catch(() => {});
      throw error;
    }
  }

  async download(job: WorkflowJob, request: Request) {
    const archive = this.archives.get(job.id);
    if (!archive || job.projectId !== archive.projectId || job.status !== 'completed') {
      return new Response('Archive not found', { status: 404 });
    }
    const { size, directory, filename } = archive;
    const range = request.headers.get('range');
    const part = range ? byteRange(range, size) : undefined;
    const headers = new Headers({
      'Accept-Ranges': 'bytes',
      'Content-Type': 'application/zip',
      'Content-Disposition': archiveDisposition(filename, archive.projectId),
      'Cache-Control': 'private, no-store',
    });
    if (range && !part) {
      headers.set('Content-Range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    if (part) headers.set('Content-Range', `bytes ${part.start}-${part.end}/${size}`);
    headers.set('Content-Length', String(part ? part.end - part.start + 1 : size));
    const status = part ? 206 : 200;
    if (request.method === 'HEAD') return new Response(null, { status, headers });

    // Track the stream before the asynchronous open, including client disconnects.
    const stream = createReadStream(filePath(directory), part);
    this.downloads.add(stream);
    stream.once('close', () => this.downloads.delete(stream));
    try {
      await once(stream, 'open');
    } catch {
      return new Response('Archive not found', { status: 404 });
    }
    return new Response(Readable.toWeb(stream, { strategy: { highWaterMark: 2 } }) as ReadableStream, { status, headers });
  }

  private async closeDownloads() {
    // Socket close can precede the file descriptor closing on cancellation.
    // Windows cannot remove the archive directory until the final handle closes.
    await Promise.all([...this.downloads].map(stream => new Promise<void>(resolve => {
      stream.once('close', resolve);
      stream.destroy();
    })));
  }

  async close(stopped = Promise.resolve()) {
    this.closed = true;
    for (const controller of this.active) controller.abort();
    try {
      // Abort work immediately, but keep completed jobs available to accepted GETs
      // until HTTP drains and the last archive reader releases its handle.
      await this.executor.close(stopped.finally(() => this.closeDownloads()));
    } finally {
      await Promise.all(this.deleting);
    }
  }
}
