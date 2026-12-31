import { amrHeaders } from './amr-request.ts';
import { amrFetch } from './link.ts';
import { SAFE_DOWNLOAD_LIMITS, SafeDownloadError, safeDownload } from './safe-download.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { currentGeneration } from '../generation-tracking.ts';

const ACTIVE_VIDEO_TASK_STATUSES = new Set(['running', 'processing', 'downloading', 'uploading']);

export function isActiveVideoTaskStatus(status: unknown): boolean {
  return ACTIVE_VIDEO_TASK_STATUSES.has(String(status ?? '').toLowerCase());
}

// AMR reports `status: running, phase: needs_reconciliation` when it could not confirm
// the submission. The task may still finish later, but it is not live progress.
export const NEEDS_RECONCILIATION = 'needs_reconciliation';
export function isUnconfirmedVideoTask(task: Record<string, unknown> | null | undefined): boolean {
  return String(task?.phase ?? '').toLowerCase() === NEEDS_RECONCILIATION;
}

// Consecutive unconfirmed polls before the local wait stops and the video slot is released.
export const UNCONFIRMED_VIDEO_TASK_POLLS = 3;

export interface VideoPollState { lastRunningMs?: number; unconfirmedPolls?: number }

// Count consecutive unconfirmed polls. Callers with a recoverable order stop on them
// (see mediaPollDelay); callers without one keep the original running-based wait.
export function videoPollState(previous: VideoPollState, task: Record<string, unknown>, elapsedMs: number): VideoPollState {
  const unconfirmedPolls = isUnconfirmedVideoTask(task) ? (previous.unconfirmedPolls ?? 0) + 1 : undefined;
  return { ...(isActiveVideoTaskStatus(task.status) ? { lastRunningMs: elapsedMs } : {}), ...(unconfirmedPolls ? { unconfirmedPolls } : {}) };
}

// Keep the original order when recovery finds it still pending. Record only
// whether its submission result is unconfirmed; never re-submit the generation.
export async function markPendingVideoOrder(
  order: { waitTimedOut?: boolean | typeof NEEDS_RECONCILIATION }, task: Record<string, unknown>,
  update: (status: 'pending') => Promise<void>,
): Promise<undefined> {
  const unconfirmed = isUnconfirmedVideoTask(task);
  if (unconfirmed === (order.waitTimedOut === NEEDS_RECONCILIATION)) return;
  order.waitTimedOut = unconfirmed ? NEEDS_RECONCILIATION : true;
  await update('pending');
}

// Only a recent, explicit running state can extend the wait for a video.
// Do not spend the extra time on an ambiguous submission or a dead connection.
// An unconfirmed task stops the local wait after a short confirmation.
export function mediaPollDelay(elapsedMs: number, timeoutMs: number, lastRunningMs?: number, unconfirmedPolls = 0) {
  if (unconfirmedPolls >= UNCONFIRMED_VIDEO_TASK_POLLS) return 0;
  if (elapsedMs < timeoutMs) return 2500;
  if (lastRunningMs === undefined || elapsedMs - lastRunningMs >= 90_000 || elapsedMs >= 30 * 60_000) return 0;
  return 15_000;
}

// Retry only a temporary refusal before an image task was accepted. The caller
// keeps the original body, account, uploads and idempotency key for both attempts.
export async function submitImageWithRecovery(
  url: string, headers: Record<string, string>, body: string,
  check: () => Promise<void>, signal?: AbortSignal,
  onRetry?: () => void,
) {
  const send = async () => {
    signal?.throwIfAborted();
    await check();
    const deadline = AbortSignal.timeout(90_000);
    const response = await amrFetch(url, {
      method: 'POST', headers, body,
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    currentGeneration()?.response(response.status);
    return response;
  };
  const res = await send();
  if (res.status !== 503 || !headers['Idempotency-Key'] || res.headers.has('Retry-After')) return res;
  const refusal = await res.clone().json().catch(() => null); // fail-open: non-JSON 503 refusal body skips retry and returns original response
  if (refusal?.error !== 'service_unavailable' || refusal.task_id ||
      !/membership entitlement is temporarily unavailable/i.test(String(refusal.message))) return res;
  await res.body?.cancel().catch(() => {});
  onRetry?.();
  await delay(1500, undefined, { signal });
  return send();
}

// A paid task already exists. Never re-submit the generation to recover its bytes.
export async function downloadVideoContent(
  url: string, headers: Record<string, string>, signal?: AbortSignal,
  onRetry?: () => void, attemptMs = 120_000,
  onHttpError?: (res: Response) => Promise<void>,
): Promise<Buffer> {
  const origin = new URL(url).origin;
  const authHeaders = { ...headers, ...amrHeaders(url) };
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    let status: number | undefined;
    try {
      const res = await safeDownload(url, {
        policy: 'same-origin-or-public',
        allowedOrigin: origin,
        authOrigin: origin,
        authHeaders,
        maxBytes: SAFE_DOWNLOAD_LIMITS.video,
        idleMs: attemptMs,
        maxRedirects: 5,
        signal,
      });
      if (!res.buffer.length) throw new Error('OpenDesign video download empty');
      return res.buffer;
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof SafeDownloadError) {
        if (error.code === 'MEDIA_TOO_LARGE' || error.code === 'UNSAFE_URL' || error.code === 'TOO_MANY_REDIRECTS') {
          throw error;
        }
        if (error.code === 'HTTP_ERROR') {
          status = error.status;
          if (onHttpError) await onHttpError(new Response(error.safeDetail, { status: error.status }));
          if (attempt || (status >= 300 && status < 500)) {
            throw new Error(`OpenDesign video download HTTP ${status}`);
          }
        }
      }
      if (attempt || (status !== undefined && status >= 300 && status < 500)) throw error;
      onRetry?.();
      await delay(500, undefined, { signal });
    }
  }
}
