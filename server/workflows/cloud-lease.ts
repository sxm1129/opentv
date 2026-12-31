import { AsyncLocalStorage } from 'node:async_hooks';
import type { JobSchedulerAdapter, JobScope } from '../cloud-contracts.ts';
import type { WorkflowJob } from '../../shared/types.ts';
import { VideoPendingError } from '../providers/errors.ts';

export interface CloudJobSchedulerContext {
  scheduler: JobSchedulerAdapter;
  scope: JobScope;
  job: WorkflowJob;
  signal: AbortSignal;
  /** True when the enclosing HTTP job or outer node lease already holds a work_units slot. */
  holdsLease: boolean;
  onQueuePosition?: (aheadCount: number) => void;
}

const schedulerAls = new AsyncLocalStorage<CloudJobSchedulerContext>();

export function withCloudJobScheduler<T>(
  ctx: CloudJobSchedulerContext,
  fn: () => Promise<T>,
): Promise<T> {
  return schedulerAls.run(ctx, fn);
}

export function hasCloudJobScheduler(): boolean {
  return schedulerAls.getStore() !== undefined;
}

export function nodeNeedsCloudLease(
  node: { type: string; data: { model?: string; mode?: string; scriptShots?: readonly unknown[] } },
  recoveringVideo: boolean,
): boolean {
  if (recoveringVideo) return true;
  const modeLower = (node.data.mode || '').toLowerCase();
  if (node.type === 'text') return Boolean(node.data.model) || modeLower === 'llm';
  if (node.type === 'script') return !(node.data.scriptShots?.length && modeLower === 'manual');
  if (node.type === 'stage3d' || node.type === 'note' || node.type === 'group') return false;
  return true;
}

/**
 * Acquire a `work_units` concurrency lease for a leaf operation running inside a parent workflow job.
 * No-op in Desktop/local mode or when the current execution context already holds a lease.
 */
export async function withCloudResourceLease<T>(
  resourceClass: 'remote' | 'ffmpeg',
  unitId: string,
  signal: AbortSignal | undefined,
  fn: (leaseSignal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  const ctx = schedulerAls.getStore();
  if (!ctx || ctx.holdsLease) {
    return fn(signal);
  }
  const waitSignal = signal ? AbortSignal.any([ctx.signal, signal]) : ctx.signal;
  waitSignal.throwIfAborted();
  const lease = await ctx.scheduler.enqueueAndAcquire({
    scope: ctx.scope,
    job: ctx.job,
    unitId,
    resourceClass,
    signal: waitSignal,
    onQueuePosition: (ahead) => ctx.onQueuePosition?.(ahead),
  });
  const runSignal = AbortSignal.any([waitSignal, lease.signal]);
  let settled = false;
  try {
    runSignal.throwIfAborted();
    // Mark holdsLease=true inside leaf execution so nested helpers (e.g. ffprobe) never double-acquire.
    const result = await schedulerAls.run({ ...ctx, holdsLease: true, signal: runSignal }, () => fn(runSignal));
    try {
      await lease.releaseCompleted();
      settled = true;
    } catch {
      // fail-open: isolate releaseCompleted error so completed leaf work is never downgraded to error; finally retries releaseDetached.
    }
    return result;
  } catch (error) {
    const isPending = error instanceof VideoPendingError && !runSignal.aborted;
    const message = error instanceof Error ? error.message : String(error);
    if (isPending) {
      // fail-open: preserve VideoPendingError while releasing detached slot; finally retries if needed.
      await lease.releaseDetached().then(() => { settled = true; }).catch(() => undefined);
    } else {
      // fail-open: preserve original leaf error while releasing slot; finally retries if needed.
      await lease.releaseFailed(undefined, message).then(() => { settled = true; }).catch(() => undefined);
    }
    throw error;
  } finally {
    if (!settled) {
      // fail-open: guarantee slot release even if earlier release call threw transiently.
      await lease.releaseDetached().catch(() => undefined);
    }
  }
}

export async function withCloudNodeLease<T>(
  node: { type: string; data: { model?: string; mode?: string; scriptShots?: readonly unknown[] } },
  recoveringVideo: boolean,
  unitId: string,
  controller: AbortController,
  fn: () => Promise<T>,
): Promise<T> {
  if (!hasCloudJobScheduler() || !nodeNeedsCloudLease(node, recoveringVideo)) return fn();
  const resourceClass: 'remote' | 'ffmpeg' = node.type === 'editor' ? 'ffmpeg' : 'remote';
  return withCloudResourceLease(resourceClass, unitId, controller.signal, async (leaseSignal) => {
    const onLeaseAbort = () => controller.abort(leaseSignal?.reason);
    if (leaseSignal && leaseSignal !== controller.signal) {
      leaseSignal.addEventListener('abort', onLeaseAbort, { once: true });
    }
    try {
      return await fn();
    } finally {
      if (leaseSignal && leaseSignal !== controller.signal) {
        leaseSignal.removeEventListener('abort', onLeaseAbort);
      }
    }
  });
}
